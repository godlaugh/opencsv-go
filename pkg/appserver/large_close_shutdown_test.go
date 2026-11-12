//go:build opencsv_browser_test

package appserver

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"
)

type shutdownCleanupGate struct {
	*browserReadGate
	closing chan struct{}
	finish  <-chan struct{}
	once    sync.Once
}

func (gate *shutdownCleanupGate) Close() error {
	gate.once.Do(func() {
		close(gate.closing)
		<-gate.finish
		_ = gate.browserReadGate.Close()
	})
	return nil
}

func TestServerShutdownJoinsInflightLargeClose(t *testing.T) {
	server := largeAPIServer(t)
	finish := make(chan struct{})
	var release sync.Once
	unblock := func() { release.Do(func() { close(finish) }) }
	t.Cleanup(unblock)
	created := make(chan *shutdownCleanupGate, 1)
	server.documents.SetBrowserTestSources(nil, func(file *os.File) io.ReadCloser {
		reader := newBrowserReadGate(0, browserReadPlan{Kind: "index", Path: file.Name()}, false)
		reader.file, reader.probe.Started = file, true
		gate := &shutdownCleanupGate{browserReadGate: reader, closing: make(chan struct{}), finish: finish}
		created <- gate
		return gate
	}, nil)
	network := httptest.NewServer(server.Handler())
	t.Cleanup(func() { unblock(); network.Close() })
	client := network.Client()
	client.Timeout = 5 * time.Second
	var opened openResponse
	postSocketJSON(t, client, network.URL+"/api/open", map[string]any{"path": largeAPIFixture(t)}, &opened)
	var gate *shutdownCleanupGate
	select {
	case gate = <-created:
	case <-time.After(5 * time.Second):
		t.Fatal("index reader did not start")
	}
	request, err := json.Marshal(closeRequest{DocumentID: opened.DocumentID, Force: true})
	if err != nil {
		t.Fatal(err)
	}
	type closeResult struct {
		status int
		body   []byte
		err    error
	}
	closed := make(chan closeResult, 1)
	go func() {
		response, err := client.Post(network.URL+"/api/close", "application/json", bytes.NewReader(request))
		if err != nil {
			closed <- closeResult{err: err}
			return
		}
		body, err := io.ReadAll(response.Body)
		_ = response.Body.Close()
		closed <- closeResult{status: response.StatusCode, body: body, err: err}
	}()
	var shutdownDone chan struct{}
	t.Cleanup(func() {
		unblock()
		select {
		case result := <-closed:
			var payload struct {
				Closed     bool   `json:"closed"`
				DocumentID string `json:"documentId"`
			}
			if result.err != nil || result.status != http.StatusOK || json.Unmarshal(result.body, &payload) != nil || !payload.Closed || payload.DocumentID != opened.DocumentID {
				t.Errorf("close response: status=%d body=%s error=%v", result.status, result.body, result.err)
			}
		case <-time.After(5 * time.Second):
			t.Error("HTTP close did not finish after releasing cleanup")
		}
		if shutdownDone != nil {
			select {
			case <-shutdownDone:
			case <-time.After(5 * time.Second):
				t.Error("server shutdown did not finish")
			}
		}
	})
	select {
	case <-gate.closing:
	case <-time.After(5 * time.Second):
		t.Fatal("physical reader cleanup did not start")
	}
	if _, exists := server.documents.Snapshot(opened.DocumentID); exists {
		t.Fatal("test requires session removal before physical cleanup")
	}
	shutdownDone = make(chan struct{})
	go func() { server.Close(); close(shutdownDone) }()
	select {
	case <-shutdownDone:
		t.Fatal("server shutdown returned while HTTP close still owned an open reader")
	case <-time.After(50 * time.Millisecond):
	}
	unblock()
	select {
	case <-shutdownDone:
	case <-time.After(5 * time.Second):
		t.Fatal("server shutdown did not join reader cleanup")
	}
	if _, err := gate.file.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("server shutdown retained the source descriptor: %v", err)
	}
}
