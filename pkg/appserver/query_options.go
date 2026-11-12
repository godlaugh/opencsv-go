package appserver

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
)

// Large saved predicates use the same immutable, bounded blocks as file uploads.
// Only sealed, purpose-specific sources may be consumed, once, as query options.
func (server *Server) readQueryOptions(r *http.Request, id string, target any) error {
	server.sourceMu.Lock()
	source := server.sources[id]
	server.sourceMu.Unlock()
	if source == nil {
		return errors.New("query options source not found")
	}
	source.mu.Lock()
	if source.purpose != "query-options" || source.opening || source.opened || !source.data.Status().Sealed {
		source.mu.Unlock()
		return errors.New("query options require an unused sealed source")
	}
	source.opening = true
	source.expiry.Stop()
	source.mu.Unlock()
	defer source.data.Close()
	reader, err := source.data.Open(r.Context())
	if err != nil {
		return err
	}
	defer reader.Close()
	decoder := json.NewDecoder(io.NewSectionReader(reader, 0, source.data.Size()))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return errors.New("query options must contain one JSON value")
	}
	return r.Context().Err()
}
