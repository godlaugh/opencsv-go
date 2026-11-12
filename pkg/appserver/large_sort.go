package appserver

import (
	"errors"
	"net/http"
	"reflect"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func (server *Server) handleLargeSortStart(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
	var request struct {
		indexControlRequest
		Options       docstore.LargeSortOptions `json:"options"`
		OptionsSource string                    `json:"optionsSource,omitempty"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if request.OptionsSource != "" {
		if !reflect.DeepEqual(request.Options, docstore.LargeSortOptions{}) {
			writeError(w, http.StatusBadRequest, errors.New("query options and optionsSource are mutually exclusive"))
			return
		}
		if err := server.readQueryOptions(r, request.OptionsSource, &request.Options); err != nil {
			writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
			return
		}
	}
	status, err := server.documents.StartLargeSort(r.Context(), request.DocumentID, request.Generation, request.Options)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	if err := writeJSONDelivery(w, r, status, 16<<10); err != nil {
		_, _ = server.documents.CancelLargeSort(status.QueryIdentity)
	}
}

func (server *Server) handleLargeSortStatus(w http.ResponseWriter, r *http.Request) {
	identity, err := readQueryIdentity(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.LargeSortStatus(identity)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleLargeSortCancel(w http.ResponseWriter, r *http.Request) {
	identity, err := readQueryIdentity(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.CancelLargeSort(identity)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}
