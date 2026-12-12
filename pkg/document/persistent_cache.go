package document

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/queryview"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

const (
	persistentCacheSchemaVersion = 1
	DefaultPersistentCacheBytes  = int64(4) << 30 // 4 GiB
	fingerprintSampleBytes       = int64(64) << 10
)

type SourceFingerprint struct {
	Source          string
	Change          [4]int64
	Size            int64
	ModTimeUnixNano int64  `json:"modTimeUnixNano"`
	SampleHash      string `json:"sampleHash"`
}

type PersistentCacheStats struct {
	Dir      string `json:"dir"`
	MaxBytes int64  `json:"maxBytes"`
	Bytes    int64  `json:"bytes"`
	Entries  int    `json:"entries"`
	Pinned   int    `json:"pinned"`
}

// PersistentCache stores immutable, completed index and query artifacts across
// sessions and server restarts. Active readers pin their cache entries so LRU
// eviction never removes files currently open by a live session.
type PersistentCache struct {
	root     string
	maxBytes int64
	mu       sync.Mutex
	pins     map[string]int
}

func DefaultPersistentCacheDir() (string, error) {
	base, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "opencsv"), nil
}

func NewPersistentCache(root string, maxBytes int64) (*PersistentCache, error) {
	if root == "" {
		return nil, errors.New("persistent cache directory is required")
	}
	if maxBytes <= 0 {
		maxBytes = DefaultPersistentCacheBytes
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	staging := filepath.Join(absRoot, "v1", ".staging")
	if err := os.MkdirAll(staging, 0o700); err != nil {
		return nil, err
	}
	// A second preview server can be writing to the same cache.
	if entries, err := os.ReadDir(staging); err == nil {
		for _, entry := range entries {
			if !entry.IsDir() || !strings.HasPrefix(entry.Name(), "opencsv-") {
				continue
			}
			if info, err := entry.Info(); err == nil && time.Since(info.ModTime()) > 24*time.Hour {
				_ = os.RemoveAll(filepath.Join(staging, entry.Name()))
			}
		}
	}
	cache := &PersistentCache{root: absRoot, maxBytes: maxBytes, pins: make(map[string]int)}
	cache.evictLocked("")
	return cache, nil
}

func (cache *PersistentCache) Root() string {
	if cache == nil {
		return ""
	}
	return cache.root
}

func (cache *PersistentCache) Clear() error {
	if cache == nil {
		return nil
	}
	cache.mu.Lock()
	defer cache.mu.Unlock()
	entries := cache.scanEntriesLocked()
	var firstErr error
	for _, entry := range entries {
		if cache.pins[entry.relKey] > 0 {
			continue
		}
		if err := os.RemoveAll(entry.dir); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (cache *PersistentCache) Stats() PersistentCacheStats {
	if cache == nil {
		return PersistentCacheStats{}
	}
	cache.mu.Lock()
	defer cache.mu.Unlock()
	entries := cache.scanEntriesLocked()
	var total int64
	for _, entry := range entries {
		total += entry.bytes
	}
	return PersistentCacheStats{
		Dir:      cache.root,
		MaxBytes: cache.maxBytes,
		Bytes:    total,
		Entries:  len(entries),
		Pinned:   len(cache.pins),
	}
}

func computeSourceFingerprint(path string) (SourceFingerprint, os.FileInfo, error) {
	file, err := os.Open(path)
	if err != nil {
		return SourceFingerprint{}, nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return SourceFingerprint{}, nil, err
	}
	if !info.Mode().IsRegular() {
		return SourceFingerprint{}, nil, errors.New("cache fingerprint requires a regular file")
	}
	size := info.Size()
	hasher := sha256.New()
	var header [16]byte
	binary.LittleEndian.PutUint64(header[0:8], uint64(size))
	binary.LittleEndian.PutUint64(header[8:16], uint64(info.ModTime().UnixNano()))
	_, _ = hasher.Write(header[:])
	buf := make([]byte, min(fingerprintSampleBytes, max(int64(1), size)))
	readSample := func(offset int64) error {
		if size <= 0 {
			return nil
		}
		length := min(fingerprintSampleBytes, size-offset)
		if length <= 0 {
			return nil
		}
		slice := buf[:length]
		n, err := file.ReadAt(slice, offset)
		if err != nil {
			return err
		}
		_, _ = hasher.Write(slice[:n])
		return nil
	}
	if err := readSample(0); err != nil {
		return SourceFingerprint{}, nil, err
	}
	if size > fingerprintSampleBytes*2 {
		if err := readSample((size - fingerprintSampleBytes) / 2); err != nil {
			return SourceFingerprint{}, nil, err
		}
	}
	if size > fingerprintSampleBytes {
		if err := readSample(size - fingerprintSampleBytes); err != nil {
			return SourceFingerprint{}, nil, err
		}
	}
	return SourceFingerprint{
		Source:          "path:" + path,
		Change:          fileChangeID(info),
		Size:            size,
		ModTimeUnixNano: info.ModTime().UnixNano(),
		SampleHash:      hex.EncodeToString(hasher.Sum(nil)),
	}, info, nil
}

func hashCanonicalJSON(tag string, payload any) string {
	data, err := json.Marshal(payload)
	if err != nil {
		return ""
	}
	sum := sha256.New()
	_, _ = sum.Write([]byte(tag))
	_, _ = sum.Write([]byte{0})
	_, _ = sum.Write(data)
	return hex.EncodeToString(sum.Sum(nil))
}

func indexCacheKey(fp SourceFingerprint, options csvcore.OpenOptions, workbook bool) string {
	if fp.SampleHash == "" {
		return ""
	}
	// Include every parser option, including quoting, locale and sheet selection.
	if options.PreviewRows <= 0 || options.PreviewRows > 160 {
		options.PreviewRows = 160
	}
	if !workbook {
		options.MergeMatchingSheets = false
		options.NumberFormatRegion = ""
	}
	return hashCanonicalJSON("v1:index", struct {
		Source   SourceFingerprint
		Options  csvcore.OpenOptions
		Workbook bool
	}{fp, options, workbook})
}

func filterQueryCacheKey(baseKey string, options LargeFilterOptions, hasHeader bool) string {
	if baseKey == "" {
		return ""
	}
	return hashCanonicalJSON("v1:filter", struct {
		BaseKey   string             `json:"baseKey"`
		HasHeader bool               `json:"hasHeader"`
		Options   LargeFilterOptions `json:"options"`
	}{BaseKey: baseKey, HasHeader: hasHeader, Options: options})
}

func sortQueryCacheKey(baseKey string, filter *LargeFilterOptions, replayKeys []SortKey, hasHeader bool) string {
	if baseKey == "" {
		return ""
	}
	return hashCanonicalJSON("v1:sort", struct {
		BaseKey    string              `json:"baseKey"`
		HasHeader  bool                `json:"hasHeader"`
		Filter     *LargeFilterOptions `json:"filter,omitempty"`
		ReplayKeys []SortKey           `json:"replayKeys"`
	}{BaseKey: baseKey, HasHeader: hasHeader, Filter: filter, ReplayKeys: replayKeys})
}

func searchQueryCacheKey(baseKey, viewKey string, options FindOptions, hasHeader bool) string {
	if baseKey == "" {
		return ""
	}
	return hashCanonicalJSON("v1:search", struct {
		BaseKey   string      `json:"baseKey"`
		ViewKey   string      `json:"viewKey,omitempty"`
		HasHeader bool        `json:"hasHeader"`
		Options   FindOptions `json:"options"`
	}{BaseKey: baseKey, ViewKey: viewKey, HasHeader: hasHeader, Options: options})
}

type cacheEntryDir struct {
	relKey   string
	dir      string
	bytes    int64
	lastUsed time.Time
}

func (cache *PersistentCache) entryDir(kind, key string) (string, string) {
	rel := kind + "/" + key
	return rel, filepath.Join(cache.root, "v1", kind, key)
}

func (cache *PersistentCache) pinEntry(kind, key string) (string, func(), bool) {
	rel, dir := cache.entryDir(kind, key)
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if _, err := os.Stat(filepath.Join(dir, "meta.json")); err != nil {
		return "", nil, false
	}
	cache.pins[rel]++
	now := time.Now()
	_ = os.Chtimes(dir, now, now)
	var once sync.Once
	unpin := func() {
		once.Do(func() {
			cache.mu.Lock()
			if cache.pins[rel] <= 1 {
				delete(cache.pins, rel)
			} else {
				cache.pins[rel]--
			}
			cache.mu.Unlock()
		})
	}
	return dir, unpin, true
}

func (cache *PersistentCache) dropCorrupt(kind, key string) {
	rel, dir := cache.entryDir(kind, key)
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.pins[rel] == 0 {
		_ = os.RemoveAll(dir)
	}
}

func linkOrCopyFile(src, dst string) (int64, error) {
	info, err := os.Stat(src)
	if err != nil {
		return 0, err
	}
	if !info.Mode().IsRegular() {
		return 0, errors.New("cache source is not a regular file")
	}
	if err := os.Link(src, dst); err == nil {
		return info.Size(), nil
	}
	in, err := os.Open(src)
	if err != nil {
		return 0, err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return 0, err
	}
	buf := make([]byte, 256<<10)
	written, copyErr := io.CopyBuffer(out, in, buf)
	closeErr := out.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(dst)
		return 0, errors.Join(copyErr, closeErr)
	}
	return written, nil
}

func (cache *PersistentCache) put(kind, key string, files map[string]string, meta any) error {
	if cache == nil || key == "" {
		return nil
	}
	var estimated int64
	for _, src := range files {
		if src == "" {
			return errors.New("missing cache source file")
		}
		info, err := os.Stat(src)
		if err != nil {
			return err
		}
		estimated += info.Size()
	}
	if estimated > cache.maxBytes {
		return nil
	}
	kindDir := filepath.Join(cache.root, "v1", kind)
	if err := os.MkdirAll(kindDir, 0o700); err != nil {
		return err
	}
	stageDir, err := os.MkdirTemp(filepath.Join(cache.root, "v1", ".staging"), "opencsv-*")
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.RemoveAll(stageDir)
		}
	}()
	for name, src := range files {
		if _, err := linkOrCopyFile(src, filepath.Join(stageDir, name)); err != nil {
			return err
		}
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	estimated += int64(len(metaBytes))
	if estimated > cache.maxBytes {
		return nil
	}
	if err := os.WriteFile(filepath.Join(stageDir, "meta.json"), metaBytes, 0o600); err != nil {
		return err
	}
	rel, finalDir := cache.entryDir(kind, key)
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if _, err := os.Stat(finalDir); err == nil {
		now := time.Now()
		_ = os.Chtimes(finalDir, now, now)
		return nil
	}
	if err := os.Rename(stageDir, finalDir); err != nil {
		if _, statErr := os.Stat(finalDir); statErr == nil {
			return nil
		}
		return err
	}
	committed = true
	now := time.Now()
	_ = os.Chtimes(finalDir, now, now)
	cache.evictLocked(rel)
	return nil
}

func (cache *PersistentCache) scanEntriesLocked() []cacheEntryDir {
	v1Dir := filepath.Join(cache.root, "v1")
	kinds, err := os.ReadDir(v1Dir)
	if err != nil {
		return nil
	}
	var entries []cacheEntryDir
	for _, kind := range kinds {
		switch kind.Name() {
		case "csv-offsets", "csv-normalized", "xlsx", "filter", "sort", "search":
		default:
			continue
		}
		if !kind.IsDir() {
			continue
		}
		kindPath := filepath.Join(v1Dir, kind.Name())
		keys, err := os.ReadDir(kindPath)
		if err != nil {
			continue
		}
		for _, item := range keys {
			if !item.IsDir() || len(item.Name()) != sha256.Size*2 {
				continue
			}
			if _, err := hex.DecodeString(item.Name()); err != nil {
				continue
			}
			dir := filepath.Join(kindPath, item.Name())
			info, err := item.Info()
			if err != nil {
				continue
			}
			var size int64
			if files, err := os.ReadDir(dir); err == nil {
				for _, file := range files {
					if fi, err := file.Info(); err == nil && !file.IsDir() {
						size += fi.Size()
					}
				}
			}
			entries = append(entries, cacheEntryDir{
				relKey:   kind.Name() + "/" + item.Name(),
				dir:      dir,
				bytes:    size,
				lastUsed: info.ModTime(),
			})
		}
	}
	return entries
}

func (cache *PersistentCache) evictLocked(keepRel string) {
	entries := cache.scanEntriesLocked()
	var total int64
	for _, entry := range entries {
		total += entry.bytes
	}
	if total <= cache.maxBytes {
		return
	}
	sort.Slice(entries, func(i, j int) bool {
		return entries[i].lastUsed.Before(entries[j].lastUsed)
	})
	for _, entry := range entries {
		if total <= cache.maxBytes {
			break
		}
		if entry.relKey == keepRel || cache.pins[entry.relKey] > 0 {
			continue
		}
		if err := os.RemoveAll(entry.dir); err == nil {
			total -= entry.bytes
		}
	}
	// Pinned readers may already fill the budget. Skip the new entry then.
	if total > cache.maxBytes && keepRel != "" {
		for _, entry := range entries {
			if entry.relKey == keepRel {
				_ = os.RemoveAll(entry.dir)
				break
			}
		}
	}
}

type persistedCSVOffsetsMeta struct {
	Schema         int              `json:"schema"`
	Document       csvcore.Document `json:"document"`
	QueryHeaders   []string         `json:"queryHeaders,omitempty"`
	SizeBytes      int64            `json:"sizeBytes"`
	ProcessedBytes int64            `json:"processedBytes"`
	IndexedBytes   int64            `json:"indexedBytes"`
	Rows           int              `json:"rows"`
}

type persistedCSVNormalizedMeta struct {
	Schema         int                  `json:"schema"`
	Document       csvcore.Document     `json:"document"`
	QueryHeaders   []string             `json:"queryHeaders,omitempty"`
	SizeBytes      int64                `json:"sizeBytes"`
	ProcessedBytes int64                `json:"processedBytes"`
	IndexedBytes   int64                `json:"indexedBytes"`
	Rows           int                  `json:"rows"`
	Columns        int                  `json:"columns"`
	ReadBytes      int64                `json:"readBytes"`
	Metadata       csvcore.FileMetadata `json:"metadata"`
}

type persistedXLSXMeta struct {
	Schema                 int               `json:"schema"`
	Document               csvcore.Document  `json:"document"`
	QueryHeaders           []string          `json:"queryHeaders,omitempty"`
	SizeBytes              int64             `json:"sizeBytes"`
	ProcessedBytes         int64             `json:"processedBytes"`
	IndexedBytes           int64             `json:"indexedBytes"`
	Rows                   int               `json:"rows"`
	Columns                int               `json:"columns"`
	Ranges                 []xlsx.SheetRange `json:"ranges,omitempty"`
	WorkBytes              int64             `json:"workBytes"`
	MissingFormulaCaches   int64             `json:"missingFormulaCaches"`
	AmbiguousNumberFormats int64             `json:"ambiguousNumberFormats"`
}

type persistedFilterMeta struct {
	Schema        int   `json:"schema"`
	Rows          int64 `json:"rows"`
	ProcessedRows int   `json:"processedRows"`
}

type persistedSortMeta struct {
	Schema            int       `json:"schema"`
	Rows              int64     `json:"rows"`
	ProcessedRows     int       `json:"processedRows"`
	Keys              int       `json:"keys"`
	ReplayKeys        []SortKey `json:"replayKeys"`
	ReplayUnavailable bool      `json:"replayUnavailable,omitempty"`
	Version           string    `json:"version,omitempty"`
	Recovered         bool      `json:"recovered,omitempty"`
	HasSearchMap      bool      `json:"hasSearchMap,omitempty"`
}

type persistedSearchMeta struct {
	Schema            int   `json:"schema"`
	Width             int   `json:"width"`
	Matches           int64 `json:"matches"`
	ProcessedRows     int   `json:"processedRows"`
	SourceRowsScanned int   `json:"sourceRowsScanned,omitempty"`
}

func (cache *PersistentCache) PutCSVOffsets(key string, doc csvcore.Document, index csvcore.ProgressiveIndex, offsets *csvcore.PagedOffsets) error {
	if cache == nil || offsets == nil || !index.Complete {
		return nil
	}
	src := offsets.SourcePath()
	if src == "" {
		return nil
	}
	doc = cloneDocument(doc)
	doc.RowIndex.Offsets = nil
	doc.RowIndex.Rows = index.Rows
	doc.RowIndex.Complete = true
	return cache.put("csv-offsets", key, map[string]string{"offsets.bin": src}, persistedCSVOffsetsMeta{
		Schema:         persistentCacheSchemaVersion,
		Document:       doc,
		QueryHeaders:   doc.QueryHeaders,
		SizeBytes:      index.SizeBytes,
		ProcessedBytes: index.ProcessedBytes,
		IndexedBytes:   index.IndexedBytes,
		Rows:           index.Rows,
	})
}

func (cache *PersistentCache) LoadCSVOffsets(key string) (csvcore.Document, *csvcore.PagedOffsets, csvcore.ProgressiveIndex, bool) {
	if cache == nil || key == "" {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	dir, unpin, ok := cache.pinEntry("csv-offsets", key)
	if !ok {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	var meta persistedCSVOffsetsMeta
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil || json.Unmarshal(raw, &meta) != nil || meta.Schema != persistentCacheSchemaVersion {
		unpin()
		cache.dropCorrupt("csv-offsets", key)
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	offsets, err := csvcore.OpenPagedOffsets(filepath.Join(dir, "offsets.bin"), int64(meta.Rows), unpin)
	if err != nil {
		unpin()
		cache.dropCorrupt("csv-offsets", key)
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	index := csvcore.NewPagedProgressiveIndex(meta.SizeBytes, meta.ProcessedBytes, meta.IndexedBytes, meta.Rows, true, offsets)
	meta.Document.QueryHeaders = meta.QueryHeaders
	return meta.Document, offsets, index, true
}

func (cache *PersistentCache) PutCSVNormalized(key string, doc csvcore.Document, state *normalizedCSVState, index csvcore.ProgressiveIndex) error {
	if cache == nil || state == nil || state.store == nil || !index.Complete {
		return nil
	}
	rowsPath, offsetsPath := state.store.SourcePaths()
	if rowsPath == "" || offsetsPath == "" {
		return nil
	}
	doc = cloneDocument(doc)
	doc.RowIndex.Offsets = nil
	doc.RowIndex.Rows = index.Rows
	doc.RowIndex.Complete = true
	return cache.put("csv-normalized", key, map[string]string{
		"rows.bin":    rowsPath,
		"offsets.bin": offsetsPath,
	}, persistedCSVNormalizedMeta{
		Schema:         persistentCacheSchemaVersion,
		Document:       doc,
		QueryHeaders:   doc.QueryHeaders,
		SizeBytes:      index.SizeBytes,
		ProcessedBytes: index.ProcessedBytes,
		IndexedBytes:   index.IndexedBytes,
		Rows:           index.Rows,
		Columns:        state.store.Columns(),
		ReadBytes:      state.readBytes,
		Metadata:       state.metadata,
	})
}

func (cache *PersistentCache) LoadCSVNormalized(key string) (csvcore.Document, *normalizedCSVState, csvcore.ProgressiveIndex, bool) {
	if cache == nil || key == "" {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	dir, unpin, ok := cache.pinEntry("csv-normalized", key)
	if !ok {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	var meta persistedCSVNormalizedMeta
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil || json.Unmarshal(raw, &meta) != nil || meta.Schema != persistentCacheSchemaVersion {
		unpin()
		cache.dropCorrupt("csv-normalized", key)
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	baseIndex := csvcore.ProgressiveIndex{
		SizeBytes:      meta.SizeBytes,
		ProcessedBytes: meta.ProcessedBytes,
		IndexedBytes:   meta.IndexedBytes,
		Rows:           meta.Rows,
		Complete:       true,
	}
	store, err := csvcore.OpenRowStore(filepath.Join(dir, "rows.bin"), filepath.Join(dir, "offsets.bin"), baseIndex, meta.Columns, unpin)
	if err != nil {
		unpin()
		cache.dropCorrupt("csv-normalized", key)
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	state := &normalizedCSVState{store: store, metadata: meta.Metadata, readBytes: meta.ReadBytes}
	meta.Document.QueryHeaders = meta.QueryHeaders
	return meta.Document, state, store.Snapshot(), true
}

func (cache *PersistentCache) PutXLSX(key string, doc csvcore.Document, state *workbookReadState, index csvcore.ProgressiveIndex) error {
	if cache == nil || state == nil || state.store == nil || !index.Complete {
		return nil
	}
	rowsPath, offsetsPath := state.store.SourcePaths()
	if rowsPath == "" || offsetsPath == "" {
		return nil
	}
	doc = cloneDocument(doc)
	doc.RowIndex.Offsets = nil
	doc.RowIndex.Rows = index.Rows
	doc.RowIndex.Complete = true
	return cache.put("xlsx", key, map[string]string{
		"rows.bin":    rowsPath,
		"offsets.bin": offsetsPath,
	}, persistedXLSXMeta{
		Schema:                 persistentCacheSchemaVersion,
		Document:               doc,
		QueryHeaders:           doc.QueryHeaders,
		SizeBytes:              index.SizeBytes,
		ProcessedBytes:         index.ProcessedBytes,
		IndexedBytes:           index.IndexedBytes,
		Rows:                   index.Rows,
		Columns:                state.store.Columns(),
		Ranges:                 append([]xlsx.SheetRange(nil), state.ranges...),
		WorkBytes:              state.workBytes,
		MissingFormulaCaches:   state.missingFormulaCaches,
		AmbiguousNumberFormats: state.ambiguousNumberFormats,
	})
}

func (cache *PersistentCache) LoadXLSX(key string) (csvcore.Document, *workbookReadState, csvcore.ProgressiveIndex, bool) {
	if cache == nil || key == "" {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	dir, unpin, ok := cache.pinEntry("xlsx", key)
	if !ok {
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	var meta persistedXLSXMeta
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil || json.Unmarshal(raw, &meta) != nil || meta.Schema != persistentCacheSchemaVersion || meta.Document.Metadata.Workbook == nil {
		unpin()
		cache.dropCorrupt("xlsx", key)
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	baseIndex := csvcore.ProgressiveIndex{
		SizeBytes:      meta.SizeBytes,
		ProcessedBytes: meta.ProcessedBytes,
		IndexedBytes:   meta.IndexedBytes,
		Rows:           meta.Rows,
		Complete:       true,
	}
	store, err := csvcore.OpenRowStore(filepath.Join(dir, "rows.bin"), filepath.Join(dir, "offsets.bin"), baseIndex, meta.Columns, unpin)
	if err != nil {
		unpin()
		cache.dropCorrupt("xlsx", key)
		return csvcore.Document{}, nil, csvcore.ProgressiveIndex{}, false
	}
	state := &workbookReadState{
		ranges:                 append([]xlsx.SheetRange(nil), meta.Ranges...),
		store:                  store,
		workBytes:              meta.WorkBytes,
		processed:              meta.WorkBytes,
		missingFormulaCaches:   meta.MissingFormulaCaches,
		ambiguousNumberFormats: meta.AmbiguousNumberFormats,
	}
	meta.Document.QueryHeaders = meta.QueryHeaders
	return meta.Document, state, store.Snapshot(), true
}

func (cache *PersistentCache) PutFilter(key string, log *queryview.RowLog, rows int64, processedRows int) error {
	if cache == nil || log == nil || key == "" {
		return nil
	}
	src := log.SourcePath()
	if src == "" {
		return nil
	}
	return cache.put("filter", key, map[string]string{"ids.bin": src}, persistedFilterMeta{
		Schema:        persistentCacheSchemaVersion,
		Rows:          rows,
		ProcessedRows: processedRows,
	})
}

func (cache *PersistentCache) LoadFilter(key string) (*queryview.RowLog, int64, int, bool) {
	if cache == nil || key == "" {
		return nil, 0, 0, false
	}
	dir, unpin, ok := cache.pinEntry("filter", key)
	if !ok {
		return nil, 0, 0, false
	}
	var meta persistedFilterMeta
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil || json.Unmarshal(raw, &meta) != nil || meta.Schema != persistentCacheSchemaVersion {
		unpin()
		cache.dropCorrupt("filter", key)
		return nil, 0, 0, false
	}
	log, err := queryview.OpenRowLog(filepath.Join(dir, "ids.bin"), 1, meta.Rows, unpin)
	if err != nil {
		unpin()
		cache.dropCorrupt("filter", key)
		return nil, 0, 0, false
	}
	return log, meta.Rows, meta.ProcessedRows, true
}

func (cache *PersistentCache) PutSort(key string, store *queryview.Store, keys int, processedRows int, replayKeys []SortKey, replayUnavailable bool) error {
	if cache == nil || store == nil || key == "" {
		return nil
	}
	rowsPath, searchMapPath := store.SourcePaths()
	if rowsPath == "" {
		return nil
	}
	files := map[string]string{"rows.bin": rowsPath}
	hasSearchMap := false
	if searchMapPath != "" {
		files["positions.duckdb"] = searchMapPath
		hasSearchMap = true
	}
	info := store.Info()
	return cache.put("sort", key, files, persistedSortMeta{
		Schema:            persistentCacheSchemaVersion,
		Rows:              store.Rows(),
		ProcessedRows:     processedRows,
		Keys:              keys,
		ReplayKeys:        append([]SortKey(nil), replayKeys...),
		ReplayUnavailable: replayUnavailable,
		Version:           info.Version,
		Recovered:         info.RecoveryEngine != "",
		HasSearchMap:      hasSearchMap,
	})
}

func (cache *PersistentCache) LoadSort(key string) (*queryview.Store, persistedSortMeta, bool) {
	if cache == nil || key == "" {
		return nil, persistedSortMeta{}, false
	}
	dir, unpin, ok := cache.pinEntry("sort", key)
	if !ok {
		return nil, persistedSortMeta{}, false
	}
	var meta persistedSortMeta
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil || json.Unmarshal(raw, &meta) != nil || meta.Schema != persistentCacheSchemaVersion {
		unpin()
		cache.dropCorrupt("sort", key)
		return nil, persistedSortMeta{}, false
	}
	searchMapPath := ""
	if meta.HasSearchMap {
		searchMapPath = filepath.Join(dir, "positions.duckdb")
	}
	store, err := queryview.OpenSealedStore(filepath.Join(dir, "rows.bin"), searchMapPath, meta.Keys, meta.Rows, meta.Version, meta.Recovered, unpin)
	if err != nil {
		unpin()
		cache.dropCorrupt("sort", key)
		return nil, persistedSortMeta{}, false
	}
	return store, meta, true
}

func (cache *PersistentCache) PutSearch(key string, log *queryview.RowLog, width int, matches int64, processedRows, sourceRowsScanned int) error {
	if cache == nil || log == nil || key == "" {
		return nil
	}
	src := log.SourcePath()
	if src == "" {
		return nil
	}
	return cache.put("search", key, map[string]string{"ids.bin": src}, persistedSearchMeta{
		Schema:            persistentCacheSchemaVersion,
		Width:             width,
		Matches:           matches,
		ProcessedRows:     processedRows,
		SourceRowsScanned: sourceRowsScanned,
	})
}

func (cache *PersistentCache) LoadSearch(key string, expectedWidth int) (*queryview.RowLog, persistedSearchMeta, bool) {
	if cache == nil || key == "" {
		return nil, persistedSearchMeta{}, false
	}
	dir, unpin, ok := cache.pinEntry("search", key)
	if !ok {
		return nil, persistedSearchMeta{}, false
	}
	var meta persistedSearchMeta
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil || json.Unmarshal(raw, &meta) != nil || meta.Schema != persistentCacheSchemaVersion || meta.Width != expectedWidth {
		unpin()
		cache.dropCorrupt("search", key)
		return nil, persistedSearchMeta{}, false
	}
	log, err := queryview.OpenRowLog(filepath.Join(dir, "ids.bin"), meta.Width, meta.Matches, unpin)
	if err != nil {
		unpin()
		cache.dropCorrupt("search", key)
		return nil, persistedSearchMeta{}, false
	}
	return log, meta, true
}
