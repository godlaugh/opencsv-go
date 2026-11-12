package appserver

import (
	"net/http"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func (server *Server) handleLargeCopyWindow(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var request struct {
		docstore.QueryIdentity
		Start    int   `json:"start"`
		Count    int   `json:"count"`
		Columns  []int `json:"columns"`
		MaxBytes int64 `json:"maxBytes"`
		Header   bool  `json:"header"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	var window docstore.LargeCopyWindow
	var err error
	if request.Header {
		window, err = server.documents.ReadLargeCopyHeader(r.Context(), request.QueryIdentity, request.Columns, request.MaxBytes)
	} else {
		window, err = server.documents.ReadLargeCopyWindow(r.Context(), request.QueryIdentity, request.Start, request.Count, request.Columns, request.MaxBytes)
	}
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	// JSON escaping can expand selected text by six bytes per source byte.
	_ = writeJSONDelivery(w, r, window, 8<<20)
}
