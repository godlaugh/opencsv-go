package appserver

import (
	"context"
	"encoding/hex"
	"errors"
	"net/http"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/opencsv/opencsv/pkg/bytesource"
	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

type browserSource struct {
	data            *bytesource.Ranges
	name            string
	purpose         string
	mu              sync.Mutex
	opening, opened bool
	expiry          *time.Timer
}

func (server *Server) rangeSource(r *http.Request) (*browserSource, error) {
	server.sourceMu.Lock()
	defer server.sourceMu.Unlock()
	source := server.sources[r.PathValue("source")]
	if source == nil {
		return nil, errors.New("file source not found")
	}
	return source, nil
}

func (server *Server) handleCreateSource(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		Name    string `json:"name"`
		Size    int64  `json:"size"`
		Purpose string `json:"purpose,omitempty"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	request.Name = filepath.Base(request.Name)
	if (request.Purpose != "" && request.Purpose != "query-options") || request.Size <= 0 ||
		(request.Purpose == "" && (request.Name == "." || request.Name == "" || request.Size <= docstore.LargeFileThreshold)) {
		writeError(w, http.StatusBadRequest, errors.New("range upload requires a large CSV/TSV/XLSX file"))
		return
	}
	server.sourceMu.Lock()
	if server.sourcesClosed || len(server.sources) >= 16 {
		server.sourceMu.Unlock()
		writeError(w, http.StatusTooManyRequests, errors.New("file-source slots unavailable"))
		return
	}
	source, err := server.sourceStorage(request.Name, request.Size)
	if err != nil {
		server.sourceMu.Unlock()
		writeError(w, http.StatusBadRequest, err)
		return
	}
	entry := &browserSource{data: source, name: request.Name, purpose: request.Purpose}
	entry.expiry = time.AfterFunc(30*time.Second, func() {
		entry.mu.Lock()
		unused := !entry.opening && !entry.opened
		entry.mu.Unlock()
		if unused {
			_ = source.Close()
		}
	})
	server.sources[source.ID()] = entry
	server.sourceWorkers.Add(1)
	server.sourceMu.Unlock()
	go func() {
		defer server.sourceWorkers.Done()
		<-source.Done()
		entry.expiry.Stop()
		server.sourceMu.Lock()
		delete(server.sources, source.ID())
		server.sourceMu.Unlock()
	}()
	if request.Purpose == "" && server.documents.PersistentCacheEnabled() {
		w.Header().Set("X-OpenCSV-Cache", "content-v2")
	}
	if err := writeJSONDelivery(w, r, source.Status(), 16<<10); err != nil {
		_ = source.Close()
	}
}

func (server *Server) handleSourceRequests(w http.ResponseWriter, r *http.Request) {
	source, err := server.rangeSource(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	requests, err := source.data.Next(ctx)
	if errors.Is(err, context.DeadlineExceeded) {
		err = nil
	}
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"requests": requests, "source": source.data.Status()})
}

func (server *Server) handleSourceStatus(w http.ResponseWriter, r *http.Request) {
	source, err := server.rangeSource(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, source.data.Status())
}

func (server *Server) handleSourceBlock(w http.ResponseWriter, r *http.Request) {
	source, err := server.rangeSource(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err)
		return
	}
	block, err := strconv.ParseInt(r.PathValue("block"), 10, 64)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, bytesource.BlockBytes+1)
	if source.purpose == "query-options" {
		if err := source.data.RequestBlock(block); err != nil {
			writeError(w, http.StatusBadRequest, err)
			return
		}
	}
	err = source.data.Write(r.Context(), block, r.Body)
	if err != nil && !errors.Is(err, bytesource.ErrAvailable) {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	source.mu.Lock()
	if source.purpose == "query-options" && !source.opening {
		source.expiry.Reset(30 * time.Second)
	}
	source.mu.Unlock()
	writeJSON(w, http.StatusOK, source.data.Status())
}

func (server *Server) handleOpenSource(w http.ResponseWriter, r *http.Request) {
	region, err := xlsx.ParseNumberFormatRegion(r.URL.Query().Get("numberFormatRegion"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	encoding, err := csvcore.ParseOpenEncoding(r.URL.Query().Get("encodingName"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	source, err := server.rangeSource(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err)
		return
	}
	source.mu.Lock()
	if source.purpose != "" || source.opening || source.opened {
		source.mu.Unlock()
		writeError(w, http.StatusConflict, errors.New("source already opening or opened"))
		return
	}
	source.opening = true
	source.expiry.Stop()
	source.mu.Unlock()
	contentHash := r.Header.Get("X-OpenCSV-Content-V2")
	modified, _ := strconv.ParseInt(r.Header.Get("X-OpenCSV-Modified"), 10, 64)
	if _, err := hex.DecodeString(contentHash); err != nil {
		contentHash = ""
	}
	options := csvcore.OpenOptions{PreviewRows: 160, Encoding: encoding, NumberFormatRegion: region, MergeMatchingSheets: r.URL.Query().Get("mergeMatchingSheets") == "true"}
	session, err := server.documents.OpenBrowserFile(r.Context(), source.data, source.name, options, contentHash, modified)
	source.mu.Lock()
	source.opening = false
	source.opened = err == nil
	source.mu.Unlock()
	if err != nil {
		_ = source.data.Close()
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	server.deliverOpen(w, r, session)
}

func (server *Server) handleRetrySource(w http.ResponseWriter, r *http.Request) {
	source, err := server.rangeSource(r)
	if err != nil {
		writeError(w, http.StatusNotFound, err)
		return
	}
	source.mu.Lock()
	opened := source.opened && !source.opening && source.purpose == ""
	source.mu.Unlock()
	if !opened {
		writeError(w, http.StatusConflict, errors.New("source retry requires an open document"))
		return
	}
	if err := source.data.Retry(r.Context()); err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	writeJSON(w, http.StatusOK, source.data.Status())
}

func (server *Server) handleDeleteSource(w http.ResponseWriter, r *http.Request) {
	source, err := server.rangeSource(r)
	if err != nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if err := source.data.Close(); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (server *Server) closeSources() {
	server.sourceMu.Lock()
	server.sourcesClosed = true
	sources := make([]*browserSource, 0, len(server.sources))
	for _, source := range server.sources {
		sources = append(sources, source)
	}
	server.sourceMu.Unlock()
	for _, source := range sources {
		_ = source.data.Close()
	}
	server.sourceWorkers.Wait()
}
