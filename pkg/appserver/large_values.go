package appserver

import (
	"net/http"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func (server *Server) handleLargeValuesStart(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		indexControlRequest
		Column int `json:"column"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.StartLargeValues(r.Context(), request.DocumentID, request.Generation, request.Column)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	if err := writeJSONDelivery(w, r, status, 16<<10); err != nil {
		_ = server.documents.CloseLargeValues(status.QueryIdentity)
	}
}

func (server *Server) handleLargeValuesStatus(w http.ResponseWriter, r *http.Request) {
	identity, err := readQueryIdentity(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.LargeValuesStatus(identity)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleLargeValuesCancel(w http.ResponseWriter, r *http.Request) {
	identity, err := readQueryIdentity(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.CancelLargeValues(identity)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleLargeValuesClose(w http.ResponseWriter, r *http.Request) {
	identity, err := readQueryIdentity(w, r)
	if err == nil {
		err = server.documents.CloseLargeValues(identity)
	}
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, map[string]bool{"closed": true}, 4096)
}

func (server *Server) handleLargeValuesPage(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
	var request struct {
		docstore.QueryIdentity
		After    int64  `json:"after"`
		Limit    int    `json:"limit"`
		Query    string `json:"query"`
		Previous bool   `json:"previous"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	page, err := server.documents.LargeValuesPageDirection(r.Context(), request.QueryIdentity, request.After, request.Limit, request.Query, request.Previous)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, page, 4<<20)
}
