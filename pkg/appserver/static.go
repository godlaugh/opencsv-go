package appserver

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const maxCachedStaticAssetBytes = 16 << 20

type cachedStaticAsset struct {
	size        int64
	modTime     time.Time
	contentType string
	etag        string
	raw         []byte
	gzip        []byte
}

type staticAssetHandler struct {
	root string
	mu   sync.RWMutex
	byID map[string]*cachedStaticAsset
}

func newStaticAssetHandler(webDir string) *staticAssetHandler {
	absRoot, err := filepath.Abs(webDir)
	if err != nil {
		absRoot = webDir
	}
	return &staticAssetHandler{
		root: absRoot,
		byID: make(map[string]*cachedStaticAsset),
	}
}

func (handler *staticAssetHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	cleaned := path.Clean("/" + r.URL.Path)
	if cleaned == "/" {
		cleaned = "/index.html"
	}
	rel := strings.TrimPrefix(cleaned, "/")
	fullPath := filepath.Join(handler.root, filepath.FromSlash(rel))
	relCheck, err := filepath.Rel(handler.root, fullPath)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(os.PathSeparator)) {
		http.NotFound(w, r)
		return
	}
	info, err := os.Stat(fullPath)
	if os.IsNotExist(err) && r.URL.Path == "/favicon.ico" && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if err != nil {
		http.NotFound(w, r)
		return
	}
	if info.IsDir() {
		fullPath = filepath.Join(fullPath, "index.html")
		info, err = os.Stat(fullPath)
		if err != nil || info.IsDir() {
			http.NotFound(w, r)
			return
		}
	}
	if !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if info.Size() > maxCachedStaticAssetBytes {
		http.ServeFile(w, r, fullPath)
		return
	}
	asset, err := handler.load(fullPath, info)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	headers := w.Header()
	headers.Set("ETag", asset.etag)
	headers.Set("Cache-Control", "public, max-age=0, must-revalidate")
	headers.Set("Vary", "Accept-Encoding")
	if etagMatches(r.Header.Get("If-None-Match"), asset.etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}
	headers.Set("Content-Type", asset.contentType)
	payload := asset.raw
	if len(asset.gzip) > 0 && acceptsGzip(r.Header.Get("Accept-Encoding")) {
		headers.Set("Content-Encoding", "gzip")
		payload = asset.gzip
	}
	headers.Set("Content-Length", strconv.Itoa(len(payload)))
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write(payload)
}

func (handler *staticAssetHandler) load(fullPath string, info os.FileInfo) (*cachedStaticAsset, error) {
	handler.mu.RLock()
	cached := handler.byID[fullPath]
	handler.mu.RUnlock()
	if cached != nil && cached.size == info.Size() && cached.modTime.Equal(info.ModTime()) {
		return cached, nil
	}
	raw, err := os.ReadFile(fullPath)
	if err != nil {
		return nil, err
	}
	contentType := detectStaticContentType(fullPath, raw)
	sum := sha256.Sum256(raw)
	etag := `"` + hex.EncodeToString(sum[:16]) + `"`
	var compressed []byte
	if len(raw) >= 256 && isCompressibleContentType(contentType) {
		var buf bytes.Buffer
		zw, err := gzip.NewWriterLevel(&buf, gzip.DefaultCompression)
		if err == nil {
			if _, werr := zw.Write(raw); werr == nil && zw.Close() == nil && buf.Len() < len(raw) {
				compressed = buf.Bytes()
			}
		}
	}
	asset := &cachedStaticAsset{
		size:        info.Size(),
		modTime:     info.ModTime(),
		contentType: contentType,
		etag:        etag,
		raw:         raw,
		gzip:        compressed,
	}
	handler.mu.Lock()
	handler.byID[fullPath] = asset
	handler.mu.Unlock()
	return asset, nil
}

func detectStaticContentType(fullPath string, raw []byte) string {
	ext := strings.ToLower(filepath.Ext(fullPath))
	switch ext {
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	}
	if detected := mime.TypeByExtension(ext); detected != "" {
		return detected
	}
	return http.DetectContentType(raw)
}

func isCompressibleContentType(contentType string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.Split(contentType, ";")[0]))
	return strings.HasPrefix(base, "text/") ||
		base == "application/javascript" ||
		base == "application/json" ||
		base == "image/svg+xml"
}

func acceptsGzip(header string) bool {
	if header == "" {
		return false
	}
	for _, part := range strings.Split(header, ",") {
		item := strings.TrimSpace(part)
		if item == "" {
			continue
		}
		fields := strings.Split(item, ";")
		encoding := strings.ToLower(strings.TrimSpace(fields[0]))
		if encoding != "gzip" && encoding != "*" {
			continue
		}
		rejected := false
		for _, param := range fields[1:] {
			param = strings.TrimSpace(param)
			if strings.HasPrefix(strings.ToLower(param), "q=") {
				q, err := strconv.ParseFloat(strings.TrimSpace(param[2:]), 64)
				if err == nil && q <= 0 {
					rejected = true
				}
			}
		}
		if !rejected {
			return true
		}
	}
	return false
}

func etagMatches(ifNoneMatch, etag string) bool {
	if ifNoneMatch == "" {
		return false
	}
	for _, part := range strings.Split(ifNoneMatch, ",") {
		candidate := strings.TrimSpace(part)
		if candidate == "*" || candidate == etag || strings.TrimPrefix(candidate, "W/") == etag {
			return true
		}
	}
	return false
}
