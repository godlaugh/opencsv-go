package document

import (
	"context"
	"errors"
	"os"

	"github.com/opencsv/opencsv/pkg/csvcore"
	"github.com/opencsv/opencsv/pkg/xlsx"
)

var ErrManagerClosed = errors.New("document manager is closed")

// OpenPathContext owns the size policy. Source labels cannot opt out of it.
func (manager *Manager) OpenPathContext(ctx context.Context, path string, kind SourceKind, displayName string, options csvcore.OpenOptions) (*Session, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	manager.mu.Lock()
	closed := manager.closed
	manager.mu.Unlock()
	if closed {
		return nil, ErrManagerClosed
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("open requires a regular file")
	}
	var mergeWarning string
	var matching []csvcore.WorkbookSheetInfo
	if isXLSXPath(path) {
		file, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		stream, err := xlsx.RequiresStreaming(file, info.Size(), LargeFileThreshold)
		if err == nil && !stream && (options.HasHeader == nil || *options.HasHeader) {
			var book *xlsx.StreamWorkbook
			book, err = xlsx.OpenStream(ctx, file, info.Size(), "")
			if err == nil {
				var sheets []xlsx.WorksheetInfo
				sheets, err = book.MatchingSheets(ctx, xlsx.DecodeOptions{SheetName: options.SheetName, SheetIndex: options.SheetIndex, NumberFormatRegion: options.NumberFormatRegion})
				stream = options.MergeMatchingSheets && len(sheets) > 1
				if len(sheets) > 1 {
					matching = workbookSheetInfos(sheets)
				}
				if err != nil && ctx.Err() == nil {
					mergeWarning, err = err.Error(), nil
					if !options.MergeMatchingSheets {
						mergeWarning = ""
					}
				}
				err = errors.Join(err, book.Close())
			}
		}
		_ = file.Close()
		if err != nil {
			return nil, err
		}
		if stream {
			return manager.OpenLargeWorkbookPathContext(ctx, path, kind, displayName, options)
		}
	}
	if !isXLSXPath(path) && info.Size() > LargeFileThreshold {
		return manager.openLargePathContext(ctx, path, kind, displayName, options)
	}
	doc, workingPath, ownsWorkingPath, err := openDocumentForPath(path, options)
	if err != nil {
		return nil, err
	}
	if doc.Metadata.Workbook != nil {
		doc.Metadata.Workbook.MergeWarning = mergeWarning
		doc.Metadata.Workbook.MatchingSheets = matching
	}
	admitted := false
	defer func() {
		if ownsWorkingPath && !admitted {
			_ = os.Remove(workingPath)
		}
	}()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if displayName == "" {
		displayName = path
	}
	session := manager.add(doc, kind, displayName, path, workingPath, ownsWorkingPath)
	if session == nil {
		manager.mu.Lock()
		closed := manager.closed
		manager.mu.Unlock()
		if closed {
			return nil, ErrManagerClosed
		}
		return nil, ErrLargeReadOnly
	}
	admitted = true
	return session, nil
}

func sessionFullAccessError(session *Session) error {
	if session.LargeRead != nil {
		return ErrLargeReadOnly
	}
	if session.Document.Metadata.Workbook != nil {
		return nil
	}
	if session.Document.Metadata.SizeBytes > LargeFileThreshold {
		return ErrLargeReadOnly
	}
	info, err := os.Stat(session.WorkingPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > LargeFileThreshold {
		return ErrLargeReadOnly
	}
	return nil
}

func (manager *Manager) CheckFullDocumentAccess(id string) error {
	session, ok := manager.Snapshot(id)
	if !ok {
		return errors.New("document not found")
	}
	return sessionFullAccessError(session)
}

// CheckMaterializationPaths also protects aliases and a large session whose
// source was replaced by a smaller file. Missing output paths remain allowed.
func (manager *Manager) CheckMaterializationPaths(paths ...string) error {
	for _, path := range paths {
		if path == "" {
			continue
		}
		info, err := os.Stat(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		manager.mu.Lock()
		protected := false
		for _, session := range manager.sessions {
			if session.large != nil && (sameFilePath(path, session.WorkingPath) ||
				(info != nil && os.SameFile(info, session.large.base))) {
				protected = true
				break
			}
		}
		manager.mu.Unlock()
		if protected || (info != nil && (!info.Mode().IsRegular() || info.Size() > LargeFileThreshold)) {
			return ErrLargeReadOnly
		}
	}
	return nil
}

// CloseAll rejects new admissions and waits for each owned index/window job.
// It never removes source files, including temporary paths supplied by callers.
func (manager *Manager) CloseAll() {
	manager.mu.Lock()
	manager.closed = true
	ids := make([]string, 0, len(manager.sessions))
	for id := range manager.sessions {
		ids = append(ids, id)
	}
	manager.mu.Unlock()
	for _, id := range ids {
		_, _ = manager.Close(id, true)
	}
	// Admission is closed, so no new session can enter this lifetime count.
	manager.largeSessions.Wait()
}
