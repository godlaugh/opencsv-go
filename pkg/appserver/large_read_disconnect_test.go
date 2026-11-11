//go:build opencsv_browser_test

package appserver

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

type socketDeliveryGate struct {
	partial    bool
	entered    chan []byte
	release    chan struct{}
	cancelled  chan struct{}
	done       chan struct{}
	releaseOne sync.Once
}

func (gate *socketDeliveryGate) unblock() { gate.releaseOne.Do(func() { close(gate.release) }) }

type socketDeliveryWriter struct {
	http.ResponseWriter
	gate *socketDeliveryGate
}

func (writer socketDeliveryWriter) Unwrap() http.ResponseWriter { return writer.ResponseWriter }

func (writer socketDeliveryWriter) Write(data []byte) (int, error) {
	written := 0
	if writer.gate.partial {
		n, err := writer.ResponseWriter.Write(data[:len(data)/2])
		written = n
		if err != nil {
			return n, err
		}
		if err := http.NewResponseController(writer.ResponseWriter).Flush(); err != nil {
			return n, err
		}
	}
	writer.gate.entered <- append([]byte(nil), data...)
	<-writer.gate.release
	n, err := writer.ResponseWriter.Write(data[written:])
	return written + n, err
}

func waitSocketEvent(t *testing.T, event <-chan struct{}, name string) {
	t.Helper()
	select {
	case <-event:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", name)
	}
}

func waitSocketIndex(t *testing.T, sources <-chan *browserReadGate) *browserReadGate {
	t.Helper()
	var gate *browserReadGate
	select {
	case gate = <-sources:
	case <-time.After(5 * time.Second):
		t.Fatal("index source was not opened")
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if gate.snapshot().Blocked {
			return gate
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("index source did not block")
	return nil
}

func postSocketJSON(t *testing.T, client *http.Client, address string, value any, result any) {
	t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	response, err := client.Post(address, "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, err := io.ReadAll(response.Body)
	if err != nil || response.StatusCode != http.StatusOK {
		t.Fatalf("HTTP %d: %s (%v)", response.StatusCode, data, err)
	}
	if result != nil {
		if err := json.Unmarshal(data, result); err != nil {
			t.Fatal(err)
		}
	}
}

func TestLargeReadSocketDisconnectOwnsOpenAndRetry(t *testing.T) {
	path := largeAPIFixture(t)
	source, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	hash := sha256.Sum256(source)
	for _, operation := range []string{"open", "retry"} {
		for _, stage := range []string{"before-body", "mid-body"} {
			t.Run(operation+"/"+stage, func(t *testing.T) {
				server := largeAPIServer(t)
				sources := make(chan *browserReadGate, 8)
				server.documents.SetBrowserTestSources(nil, func(file *os.File) io.ReadCloser {
					gate := newBrowserReadGate(0, browserReadPlan{Kind: "index", Path: file.Name()}, false)
					gate.file, gate.probe.Started = file, true
					sources <- gate
					return gate
				}, nil)
				deliveries := make(chan *socketDeliveryGate, 1)
				network := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Header.Get("X-OpenCSV-Test-Gate") != "1" {
						server.Handler().ServeHTTP(w, r)
						return
					}
					gate := <-deliveries
					stop := context.AfterFunc(r.Context(), func() { close(gate.cancelled) })
					defer stop()
					defer close(gate.done)
					server.Handler().ServeHTTP(socketDeliveryWriter{w, gate}, r)
				}))
				defer network.Close()
				client := network.Client()
				client.Timeout = 5 * time.Second
				address, _ := url.Parse(network.URL)
				for cycle := 0; cycle < 3; cycle++ {
					var retained openResponse
					route := "/api/open"
					var requestBody any = map[string]any{"path": path}
					if operation == "retry" {
						postSocketJSON(t, client, network.URL+"/api/open", requestBody, &retained)
						initial := waitSocketIndex(t, sources)
						if initial.snapshot().Closed {
							t.Fatal("successful delivery incorrectly cancelled its session-owned index")
						}
						requestBody = indexControlRequest{DocumentID: retained.DocumentID, Generation: 1}
						postSocketJSON(t, client, network.URL+"/api/index-cancel", requestBody, nil)
						if !initial.snapshot().Closed {
							t.Fatal("initial cancellation did not close the real file")
						}
						route = "/api/index-retry"
					}
					gate := &socketDeliveryGate{partial: stage == "mid-body", entered: make(chan []byte, 1),
						release: make(chan struct{}), cancelled: make(chan struct{}), done: make(chan struct{})}
					defer gate.unblock()
					deliveries <- gate
					connection, err := net.DialTimeout("tcp", address.Host, 5*time.Second)
					if err != nil {
						t.Fatal(err)
					}
					var partialBody io.Closer
					defer func() {
						_ = connection.Close()
						if partialBody != nil {
							_ = partialBody.Close()
						}
					}()
					_ = connection.SetDeadline(time.Now().Add(5 * time.Second))
					body, _ := json.Marshal(requestBody)
					request, _ := http.NewRequest(http.MethodPost, network.URL+route, bytes.NewReader(body))
					request.Header.Set("Content-Type", "application/json")
					request.Header.Set("X-OpenCSV-Test-Gate", "1")
					if err := request.Write(connection); err != nil {
						t.Fatal(err)
					}
					var encoded []byte
					select {
					case encoded = <-gate.entered:
					case <-time.After(5 * time.Second):
						t.Fatal("open response did not reach the real transport barrier")
					}
					var opened openResponse
					if err := json.Unmarshal(encoded, &opened); err != nil {
						t.Fatal(err)
					}
					index := waitSocketIndex(t, sources)
					if _, exists := server.documents.Snapshot(opened.DocumentID); !exists || index.snapshot().Closed {
						t.Fatal("expected an existing session and open index descriptor before disconnect")
					}
					if gate.partial {
						response, err := http.ReadResponse(bufio.NewReader(connection), request)
						if err != nil {
							t.Fatal(err)
						}
						partialBody = response.Body
						first := make([]byte, 1)
						if _, err := io.ReadFull(response.Body, first); err != nil || first[0] != '{' {
							t.Fatalf("partial response was not actually delivered: %q %v", first, err)
						}
					}
					if err := connection.(*net.TCPConn).SetLinger(0); err != nil {
						t.Fatal(err)
					}
					if err := connection.Close(); err != nil {
						t.Fatal(err)
					}
					waitSocketEvent(t, gate.cancelled, "TCP disconnect cancelling the server request")
					gate.unblock()
					waitSocketEvent(t, gate.done, "handler delivery cleanup and joined worker")
					if probe := index.snapshot(); !probe.Closed || probe.Bytes != 0 || probe.Released {
						t.Fatalf("disconnected delivery did not close its held real reader: %+v", probe)
					}
					session, exists := server.documents.Snapshot(opened.DocumentID)
					if operation == "open" {
						if exists {
							t.Fatal("disconnected open left an orphan session")
						}
					} else {
						if !exists || session.ID != retained.DocumentID || session.LargeRead.Generation != 2 || session.LargeRead.State != "cancelled" {
							t.Fatalf("disconnected retry lost the existing tab: %+v", session)
						}
						window, err := server.documents.ReadLargeWindow(context.Background(), session.ID, 2, 1, 1)
						if err != nil || len(window.Rows) != 1 || len(window.Rows[0]) != 2 || window.Rows[0][0] != "1" || window.Rows[0][1] != strings.Repeat("x", 112) ||
							window.Generation != 2 || window.TotalRowsFinal || window.Pending || len(window.SourceRows) != 1 || window.SourceRows[0] != 1 {
							t.Fatalf("disconnected retry lost valid preview: %+v %v", window, err)
						}
						if _, err := server.documents.Close(session.ID, true); err != nil {
							t.Fatal(err)
						}
					}
				}
				remaining, err := os.ReadFile(path)
				if err != nil || sha256.Sum256(remaining) != hash {
					t.Fatal("disconnect cleanup changed source bytes")
				}
			})
		}
	}
}
