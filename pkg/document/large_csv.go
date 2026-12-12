package document

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

type normalizedCSVState struct {
	store     *csvcore.RowStore
	metadata  csvcore.FileMetadata
	readBytes int64
}

// Called while holding the session lock or its joined lifecycle ownership.
func (large *largeReadSession) rowStore() *csvcore.RowStore {
	if large.workbook != nil {
		return large.workbook.store
	}
	if large.normalized != nil {
		return large.normalized.store
	}
	return nil
}

func (manager *Manager) newRowStore(name string) (*csvcore.RowStore, error) {
	if manager.newRows != nil {
		return manager.newRows(name)
	}
	return csvcore.NewRowStore("")
}

func (manager *Manager) prepareNormalizedCSVPreview(ctx context.Context, source io.ReaderAt, name string, size int64, options csvcore.OpenOptions) (_ csvcore.Document, state *normalizedCSVState, index csvcore.ProgressiveIndex, err error) {
	metadata, err := csvcore.SniffStreamMetadata(ctx, source, name, size, options)
	if err != nil {
		return csvcore.Document{}, nil, index, err
	}
	stream, err := csvcore.NewDecodedCSV(ctx, io.NewSectionReader(source, 0, size), metadata)
	if err != nil {
		return csvcore.Document{}, nil, index, err
	}
	store, err := manager.newRowStore(name)
	if err != nil {
		return csvcore.Document{}, nil, index, err
	}
	defer func() {
		if err != nil {
			_ = store.Close()
		}
	}()
	state = &normalizedCSVState{store: store, metadata: metadata}
	limit := options.PreviewRows
	if limit <= 0 {
		limit = 160
	}
	limit = min(limit, 160)
	complete := false
	for store.Rows() < limit {
		row, readErr := stream.Read()
		if errors.Is(readErr, io.EOF) {
			complete = true
			break
		}
		if readErr != nil {
			return csvcore.Document{}, nil, index, readErr
		}
		if err = store.Append(ctx, row); err != nil {
			return csvcore.Document{}, nil, index, err
		}
		if stream.SourceBytesRead() >= csvcore.DefaultSampleBytes && store.Rows() >= 2 {
			break
		}
	}
	state.readBytes = stream.SourceBytesRead()
	index, err = store.Publish(ctx, complete)
	if err != nil {
		return csvcore.Document{}, nil, index, err
	}
	if complete {
		if err = store.CloseWriter(); err != nil {
			return csvcore.Document{}, nil, index, err
		}
	}
	window, headers, err := store.DisplayRows(ctx, index, csvcore.DisplayRowRange(index, 0, limit), csvcore.MaxProgressivePreviewJSONBytes-(16<<10))
	if err != nil {
		return csvcore.Document{}, nil, index, err
	}
	metadata.Dialect.EstimatedColumns = max(metadata.Dialect.EstimatedColumns, store.Columns())
	if options.HasHeader == nil && len(window.Rows) >= 2 && len(window.TruncatedCells) > 0 {
		metadata.Dialect.HasHeader = window.DetectedHeader
	}
	doc := csvcore.Document{Metadata: metadata, Preview: window.Rows, RowsScanned: len(window.Rows),
		PreviewTruncated: window.TruncatedCells, QueryHeaders: headers,
		RowIndex: csvcore.RowIndex{Path: name, SizeBytes: size, Rows: index.Rows, Complete: complete}}
	encoded, err := json.Marshal(doc)
	if err == nil && len(encoded) > csvcore.MaxProgressivePreviewJSONBytes {
		err = csvcore.ErrProgressivePreviewLimit
	}
	if err != nil {
		return csvcore.Document{}, nil, index, err
	}
	return doc, state, index, ctx.Err()
}

func setNormalizedCSVStatus(session *Session, state *normalizedCSVState) {
	status := session.LargeRead
	status.Phase = "decoding"
	status.ProcessedBytes = min(state.readBytes, state.metadata.SizeBytes)
	status.Columns = state.store.Columns()
	session.Document.Metadata.Dialect.EstimatedColumns = max(session.Document.Metadata.Dialect.EstimatedColumns, status.Columns)
}

func (manager *Manager) runNormalizedCSVIndex(id string, large *largeReadSession, job *indexJob, path string, base os.FileInfo) {
	defer close(job.done)
	state := large.normalized
	result := state.store.Snapshot()
	var failure error
	defer func() { manager.finishIndex(id, large, job, result, failure) }()
	stop := context.AfterFunc(job.ctx, func() { _ = state.store.CloseWriter() })
	defer func() { stop(); failure = errors.Join(failure, state.store.CloseWriter()) }()
	select {
	case manager.indexSlots <- struct{}{}:
		defer func() { <-manager.indexSlots }()
	case <-job.ctx.Done():
		failure = job.ctx.Err()
		return
	}
	manager.mu.Lock()
	session := manager.sessions[id]
	if session == nil || session.large != large || large.job != job || job.ctx.Err() != nil {
		manager.mu.Unlock()
		failure = context.Canceled
		return
	}
	session.LargeRead.State = "indexing"
	manager.mu.Unlock()
	if result.Complete {
		failure = checkLargeSource(large, path, nil, base)
		if failure == nil {
			failure = errors.Join(failure, state.store.CloseWriter())
		}
		if failure == nil && job.ctx.Err() == nil {
			manager.persistNormalizedCSV(id, large, job, state, result)
		}
		return
	}
	reader, file, err := openLargeSource(job.ctx, large, path, base)
	if err != nil {
		failure = err
		return
	}
	defer reader.Close()
	if file != nil {
		defer closeFileOnCancel(job.ctx, file)()
	}
	var sequential io.ReadCloser = &largeSequentialReader{Reader: io.NewSectionReader(reader, 0, state.metadata.SizeBytes), Closer: reader}
	if file != nil && manager.indexSource != nil {
		sequential = manager.indexSource(file)
	}
	stopInput := context.AfterFunc(job.ctx, func() { _ = sequential.Close() })
	defer func() { stopInput(); _ = sequential.Close() }()
	stream, err := csvcore.NewDecodedCSV(job.ctx, sequential, state.metadata)
	if err != nil {
		failure = err
		return
	}
	resumeRows := state.store.Rows()
	lastRows, lastBytes := resumeRows, state.readBytes
	publish := func(complete bool) error {
		index, err := state.store.Publish(job.ctx, complete)
		if err != nil {
			return err
		}
		result = index
		if err = checkLargeSource(large, path, file, base); err != nil {
			return err
		}
		manager.mu.Lock()
		defer manager.mu.Unlock()
		current := manager.sessions[id]
		if current == nil || current.large != large || large.job != job || job.ctx.Err() != nil {
			return context.Canceled
		}
		manager.publishIndexLocked(current, index)
		setNormalizedCSVStatus(current, state)
		lastRows, lastBytes = state.store.Rows(), state.readBytes
		return nil
	}
	for rowNumber := 0; ; rowNumber++ {
		row, err := stream.Read()
		state.readBytes = max(state.readBytes, stream.SourceBytesRead())
		if errors.Is(err, io.EOF) {
			if stream.SourceBytesRead() != state.metadata.SizeBytes || rowNumber < resumeRows {
				failure = csvcore.ErrIndexSourceChanged
			}
			break
		}
		if err != nil {
			failure = err
			break
		}
		if rowNumber < resumeRows {
			continue
		}
		if failure = state.store.Append(job.ctx, row); failure != nil {
			break
		}
		if state.store.Rows()-lastRows >= 4096 || state.readBytes-lastBytes >= 256<<10 {
			if failure = publish(false); failure != nil {
				break
			}
		}
	}
	if job.ctx.Err() == nil {
		failure = errors.Join(failure, publish(failure == nil))
	}
	if failure == nil && result.Complete && job.ctx.Err() == nil {
		failure = errors.Join(failure, state.store.CloseWriter())
		if failure == nil {
			failure = checkLargeSource(large, path, nil, base)
		}
		if failure == nil {
			manager.persistNormalizedCSV(id, large, job, state, result)
		}
	}
}

func (manager *Manager) persistNormalizedCSV(id string, large *largeReadSession, job *indexJob, state *normalizedCSVState, result csvcore.ProgressiveIndex) {
	cache := manager.persistentCache()
	if cache == nil {
		return
	}
	manager.mu.Lock()
	current := manager.sessions[id]
	var key string
	var doc csvcore.Document
	if current != nil && current.large == large && large.job == job && current.LargeRead.State != "stale" {
		key = large.datasetKey
		doc = cloneDocument(current.Document)
	}
	manager.mu.Unlock()
	if key != "" {
		_ = cache.PutCSVNormalized(key, doc, state, result)
	}
}
