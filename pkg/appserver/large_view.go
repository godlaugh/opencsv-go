package appserver

import (
	"errors"
	"net/http"
	"reflect"
	"strconv"
	"time"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func (server *Server) handleLargeFilterStart(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
	var request struct {
		indexControlRequest
		Options       docstore.LargeFilterOptions `json:"options"`
		OptionsSource string                      `json:"optionsSource,omitempty"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if request.OptionsSource != "" {
		if !reflect.DeepEqual(request.Options, docstore.LargeFilterOptions{}) {
			writeError(w, http.StatusBadRequest, errors.New("query options and optionsSource are mutually exclusive"))
			return
		}
		if err := server.readQueryOptions(r, request.OptionsSource, &request.Options); err != nil {
			writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
			return
		}
	}
	status, err := server.documents.StartLargeFilter(r.Context(), request.DocumentID, request.Generation, request.Options)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	if err := writeJSONDelivery(w, r, status, 16<<10); err != nil {
		if status.PendingSort != nil {
			_, _ = server.documents.CancelLargeSort(*status.PendingSort)
		} else {
			_, _ = server.documents.CancelLargeFilter(status.QueryIdentity)
		}
	}
}

func (server *Server) handleCurrentLargeView(w http.ResponseWriter, r *http.Request) {
	generation, err := strconv.ParseUint(r.URL.Query().Get("generation"), 10, 64)
	if err != nil || generation == 0 {
		writeError(w, http.StatusBadRequest, errors.New("a positive source generation is required"))
		return
	}
	status, err := server.documents.CurrentLargeView(r.URL.Query().Get("id"), generation)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleLargeViewStatus(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		docstore.QueryIdentity
		WaitForMs int `json:"waitForMs"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if request.WaitForMs < 0 || request.WaitForMs > int(docstore.MaxLargeViewStatusWait/time.Millisecond) {
		writeError(w, http.StatusBadRequest, errors.New("view status wait must be between 0 and 1000 ms"))
		return
	}
	status, err := server.documents.WaitLargeViewStatus(r.Context(), request.QueryIdentity, time.Duration(request.WaitForMs)*time.Millisecond)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleLargeFilterCancel(w http.ResponseWriter, r *http.Request) {
	identity, err := readQueryIdentity(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.CancelLargeFilter(identity)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleLargeViewClear(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	request, err := readIndexControl(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.ClearLargeView(request.DocumentID, request.Generation)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleLargeViewWindow(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		docstore.QueryIdentity
		Start   int  `json:"start"`
		Count   int  `json:"count"`
		Display bool `json:"display"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	read := server.documents.ReadLargeViewWindow
	if request.Display {
		read = server.documents.ReadLargeViewDisplayWindow
	}
	window, err := read(r.Context(), request.QueryIdentity, request.Start, request.Count)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, window, 4<<20)
}
