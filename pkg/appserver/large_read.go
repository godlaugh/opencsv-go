package appserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"sync"

	"github.com/opencsv/opencsv/pkg/bytesource"
	"github.com/opencsv/opencsv/pkg/csvcore"
	docstore "github.com/opencsv/opencsv/pkg/document"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

const maxLargeSessionResponseBytes = 1 << 20

type browserRowIndex struct {
	Path      string `json:"path"`
	SizeBytes int64  `json:"sizeBytes"`
	Rows      int    `json:"rows"`
	Complete  bool   `json:"complete"`
}

// Keep core/CLI serialization unchanged while never transporting offset arrays.
type browserDocument struct {
	Metadata         csvcore.FileMetadata  `json:"metadata"`
	Preview          [][]string            `json:"preview"`
	RowsScanned      int                   `json:"rowsScanned"`
	RowIndex         browserRowIndex       `json:"rowIndex"`
	PreviewTruncated []csvcore.DisplayCell `json:"previewTruncated,omitempty"`
}

func documentForBrowser(doc csvcore.Document) browserDocument {
	return browserDocument{Metadata: doc.Metadata, Preview: doc.Preview, RowsScanned: doc.RowsScanned,
		PreviewTruncated: doc.PreviewTruncated,
		RowIndex: browserRowIndex{Path: doc.RowIndex.Path, SizeBytes: doc.RowIndex.SizeBytes,
			Rows: doc.RowIndex.Rows, Complete: doc.RowIndex.Complete}}
}

type browserSession struct {
	*docstore.Session
	Document browserDocument `json:"document"`
}

func sessionForBrowser(session *docstore.Session) browserSession {
	return browserSession{Session: session, Document: documentForBrowser(session.Document)}
}

func writeSessionJSON(w http.ResponseWriter, r *http.Request, session *docstore.Session, value any) error {
	limit := 0
	if session.LargeRead != nil {
		limit = maxLargeSessionResponseBytes
	}
	return writeJSONDelivery(w, r, value, limit)
}

var jsonDeliveryBufferPool = sync.Pool{
	New: func() any {
		return bytes.NewBuffer(make([]byte, 0, 16<<10))
	},
}

func writeJSONDelivery(w http.ResponseWriter, r *http.Request, value any, limit int) error {
	buf := jsonDeliveryBufferPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer func() {
		if buf.Cap() <= 256<<10 {
			buf.Reset()
			jsonDeliveryBufferPool.Put(buf)
		}
	}()
	err := json.NewEncoder(buf).Encode(value)
	if err == nil && limit > 0 && buf.Len() > limit {
		err = errors.New("response exceeds its byte budget")
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return err
	}
	if err := r.Context().Err(); err != nil {
		return err
	}
	data := buf.Bytes()
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	n, err := w.Write(data)
	if err == nil && n != len(data) {
		err = io.ErrShortWrite
	}
	if err == nil {
		flushErr := http.NewResponseController(w).Flush()
		if flushErr != nil && !errors.Is(flushErr, http.ErrNotSupported) {
			err = flushErr
		}
	}
	if err == nil {
		err = r.Context().Err()
	}
	return err
}

func (server *Server) deliverOpen(w http.ResponseWriter, r *http.Request, session *docstore.Session) bool {
	if err := writeSessionJSON(w, r, session, openResponseFromSession(session)); err != nil {
		_, _ = server.documents.Close(session.ID, true)
		server.releaseUpload(session.ID)
		return false
	}
	return true
}

type indexControlRequest struct {
	DocumentID string `json:"documentId"`
	Generation uint64 `json:"generation"`
}

func readIndexControl(r *http.Request) (indexControlRequest, error) {
	var request indexControlRequest
	if err := readJSON(r, &request); err != nil {
		return request, err
	}
	if request.DocumentID == "" || request.Generation == 0 {
		return request, errors.New("documentId and a positive generation are required")
	}
	return request, nil
}

func (server *Server) handleIndexStatus(w http.ResponseWriter, r *http.Request) {
	status, err := server.documents.IndexStatus(r.URL.Query().Get("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, status)
}

func (server *Server) handleIndexCancel(w http.ResponseWriter, r *http.Request) {
	request, err := readIndexControl(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.CancelIndex(request.DocumentID, request.Generation)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, status)
}

func (server *Server) handleIndexRetry(w http.ResponseWriter, r *http.Request) {
	request, err := readIndexControl(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	session, err := server.documents.RetryIndexContext(r.Context(), request.DocumentID, request.Generation)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	if err := writeSessionJSON(w, r, session, openResponseFromSession(session)); err != nil {
		// A retry belongs to an existing tab; stop new work without closing it.
		_, _ = server.documents.CancelIndex(session.ID, session.LargeRead.Generation)
	}
}

func (server *Server) handleIndexEncoding(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		indexControlRequest
		EncodingName string `json:"encodingName"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if request.DocumentID == "" || request.Generation == 0 {
		writeError(w, http.StatusBadRequest, errors.New("documentId and a positive generation are required"))
		return
	}
	session, err := server.documents.ReopenLargeEncodingContext(r.Context(), request.DocumentID, request.Generation, request.EncodingName)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	if err := writeSessionJSON(w, r, session, openResponseFromSession(session)); err != nil {
		_, _ = server.documents.CancelIndex(session.ID, session.LargeRead.Generation)
	}
}

func (server *Server) handleWorksheet(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		indexControlRequest
		SheetName           string `json:"sheetName"`
		SheetIndex          int    `json:"sheetIndex"`
		MergeMatchingSheets bool   `json:"mergeMatchingSheets"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if request.DocumentID == "" || (request.Generation == 0 && !request.MergeMatchingSheets) {
		writeError(w, http.StatusBadRequest, errors.New("documentId and a positive generation are required"))
		return
	}
	session, err := server.documents.SwitchWorkbookViewContext(r.Context(), request.DocumentID, request.Generation, request.SheetName, request.SheetIndex, request.MergeMatchingSheets)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	if err := writeSessionJSON(w, r, session, openResponseFromSession(session)); err != nil {
		_, _ = server.documents.CancelIndex(session.ID, session.LargeRead.Generation)
	}
}

func (server *Server) handleWorkbookRegion(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		indexControlRequest
		NumberFormatRegion string `json:"numberFormatRegion"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if request.DocumentID == "" {
		writeError(w, http.StatusBadRequest, errors.New("documentId is required"))
		return
	}
	session, err := server.documents.ReopenWorkbookRegionContext(r.Context(), request.DocumentID, request.Generation, request.NumberFormatRegion)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	if err := writeSessionJSON(w, r, session, openResponseFromSession(session)); err != nil {
		if session.LargeRead != nil {
			_, _ = server.documents.CancelIndex(session.ID, session.LargeRead.Generation)
		}
	}
}

func (server *Server) handleLargeWindow(w http.ResponseWriter, r *http.Request, id string, start, count int) {
	generation, err := strconv.ParseUint(r.URL.Query().Get("generation"), 10, 64)
	if err != nil || generation == 0 {
		writeError(w, http.StatusBadRequest, errors.New("a positive index generation is required"))
		return
	}
	read := server.documents.ReadLargeWindow
	if r.URL.Query().Get("display") == "true" {
		read = server.documents.ReadLargeDisplayWindow
	}
	window, err := read(r.Context(), id, generation, start, count)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	_ = writeJSONDelivery(w, r, window, 4<<20)
}

func largeReadErrorCode(err error) string {
	switch {
	case errors.Is(err, csvcore.ErrIndexStorage), errors.Is(err, xlsx.ErrCacheStorage), errors.Is(err, bytesource.ErrStorage):
		return "cache-storage"
	case errors.Is(err, docstore.ErrLargeReadOnly):
		return "large-file-read-only"
	case errors.Is(err, docstore.ErrLargeSourceStale):
		return "source-stale"
	case errors.Is(err, docstore.ErrIndexGeneration):
		return "index-generation"
	case errors.Is(err, csvcore.ErrProgressiveFormat):
		return "large-format-unsupported"
	case errors.Is(err, csvcore.ErrSelectedCellLimit):
		return "copy-limit"
	case errors.Is(err, csvcore.ErrIndexRecordLimit), errors.Is(err, csvcore.ErrIndexWindowLimit),
		errors.Is(err, csvcore.ErrIndexOffsetLimit), errors.Is(err, csvcore.ErrProgressivePreviewLimit):
		return "large-resource-limit"
	case errors.Is(err, context.Canceled):
		return "cancelled"
	}
	return ""
}
