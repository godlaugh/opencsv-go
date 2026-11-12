package appserver

import (
	"io"
	"net/http"
	"strconv"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func (server *Server) handleLargeFilterLiteral(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		docstore.QueryIdentity
		Sort   bool `json:"sort"`
		Offset int  `json:"offset"`
		Limit  int  `json:"limit"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	value, size, err := server.documents.ReadLargeFilterLiteral(r.Context(), request.QueryIdentity, request.Sort, request.Offset, request.Limit)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Length", strconv.Itoa(len(value)))
	w.Header().Set("X-Query-Bytes", strconv.Itoa(size))
	w.Header().Set("X-Query-Offset", strconv.Itoa(request.Offset))
	_, _ = io.WriteString(w, value)
}
