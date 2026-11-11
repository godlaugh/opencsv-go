package appserver

import (
	"net/http"

	docstore "github.com/opencsv/opencsv/pkg/document"
)

func (server *Server) handleSearchStart(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 256<<10)
	var request struct {
		indexControlRequest
		Options docstore.FindOptions `json:"options"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.StartLargeSearch(r.Context(), request.DocumentID, request.Generation, request.Options)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	if err := writeJSONDelivery(w, r, status, 16<<10); err != nil {
		_, _ = server.documents.CancelLargeSearch(status.QueryIdentity)
	}
}

func readSearchIdentity(w http.ResponseWriter, r *http.Request) (docstore.QueryIdentity, error) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var identity docstore.QueryIdentity
	err := readJSON(r, &identity)
	return identity, err
}

func (server *Server) handleSearchStatus(w http.ResponseWriter, r *http.Request) {
	identity, err := readSearchIdentity(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.LargeSearchStatus(identity)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleSearchCancel(w http.ResponseWriter, r *http.Request) {
	identity, err := readSearchIdentity(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	status, err := server.documents.CancelLargeSearch(identity)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, status, 16<<10)
}

func (server *Server) handleSearchPage(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 4096)
	var request struct {
		docstore.QueryIdentity
		Offset int64 `json:"offset"`
		Limit  int   `json:"limit"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	page, err := server.documents.LargeSearchPage(r.Context(), request.QueryIdentity, request.Offset, request.Limit)
	if err != nil {
		writeError(w, requestContextStatus(err, http.StatusBadRequest), err)
		return
	}
	_ = writeJSONDelivery(w, r, page, 256<<10)
}
