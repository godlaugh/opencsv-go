package appserver

import (
	"net/http"

	"github.com/opencsv/opencsv/pkg/document"
)

func (server *Server) handleLargeCellPage(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		indexControlRequest
		Row    int `json:"row"`
		Column int `json:"column"`
		Offset int `json:"offset"`
		Limit  int `json:"limit"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	page, err := server.documents.ReadLargeCellPage(r.Context(), request.DocumentID, request.Generation, request.Row, request.Column, request.Offset, request.Limit)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	_ = writeJSONDelivery(w, r, page, 32<<10)
}

func (server *Server) handleLargeEdit(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 2<<20)
	var request document.LargeEditRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	result, err := server.documents.EditLarge(r.Context(), request)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if result.Session != nil {
		server.deliverOpen(w, r, result.Session)
		return
	}
	writeJSON(w, http.StatusOK, result)
}
