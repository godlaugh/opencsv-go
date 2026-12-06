package document

import (
	"context"
	"errors"
	"os"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

// Completed stores are session-owned. Sheet slices share merged data; only
// compact metadata and a bounded preview are kept for each visited view.
type cachedWorkbook struct {
	document csvcore.Document
	state    *workbookReadState
	index    csvcore.ProgressiveIndex
	base     os.FileInfo
	region   string
}

func cloneDocument(doc csvcore.Document) csvcore.Document {
	if doc.Metadata.Workbook != nil {
		book := *doc.Metadata.Workbook
		book.Sheets = append([]csvcore.WorkbookSheetInfo(nil), book.Sheets...)
		book.MergedSheets = append([]csvcore.WorkbookSheetInfo(nil), book.MergedSheets...)
		book.MatchingSheets = append([]csvcore.WorkbookSheetInfo(nil), book.MatchingSheets...)
		doc.Metadata.Workbook = &book
	}
	return doc
}

func (large *largeReadSession) retainsWorkbook(state *workbookReadState) bool {
	for _, entry := range large.workbookCache {
		if entry.state == state {
			return true
		}
	}
	return false
}

// Called after joining the producer and window readers, while owning control.
func (manager *Manager) retainWorkbook(id string, large *largeReadSession) {
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if large.workbook == nil || !large.index.Complete || large.retainsWorkbook(large.workbook) {
		return
	}
	session := manager.sessions[id]
	if session == nil || session.LargeRead.State != "ready" {
		return
	}
	if members := session.Document.Metadata.Workbook.MergedSheets; len(members) > 1 {
		kept := large.workbookCache[:0]
		for _, entry := range large.workbookCache {
			covered := false
			if len(entry.document.Metadata.Workbook.MergedSheets) == 0 && entry.region == large.options.NumberFormatRegion {
				for _, member := range members {
					if member.Index == entry.document.Metadata.Workbook.SelectedSheetIndex {
						covered = true
						break
					}
				}
			}
			if covered {
				_ = entry.state.close()
			} else {
				kept = append(kept, entry)
			}
		}
		large.workbookCache = kept
	}
	large.workbookCache = append(large.workbookCache, &cachedWorkbook{document: cloneDocument(session.Document), state: large.workbook, index: large.index, base: large.base, region: large.options.NumberFormatRegion})
}

func (large *largeReadSession) cachedWorkbook(ctx context.Context, path string, options csvcore.OpenOptions) (*cachedWorkbook, error) {
	if !options.MergeMatchingSheets {
		for _, entry := range large.workbookCache {
			book := entry.document.Metadata.Workbook
			matches := book.SelectedSheetIndex == options.SheetIndex
			if options.SheetName != "" {
				matches = book.SelectedSheetName == options.SheetName
			}
			if matches && len(book.MergedSheets) == 0 && entry.region == options.NumberFormatRegion && checkLargeSource(large, path, nil, entry.base) == nil {
				return entry, nil
			}
		}
	}
	for _, entry := range large.workbookCache {
		if entry.region != options.NumberFormatRegion || checkLargeSource(large, path, nil, entry.base) != nil {
			continue
		}
		info := entry.document.Metadata.Workbook
		selected := options.SheetIndex
		if options.SheetName != "" {
			selected = 0
			for _, sheet := range info.Sheets {
				if sheet.Name == options.SheetName {
					selected = sheet.Index
					break
				}
			}
		} else if selected == 0 && len(info.Sheets) > 0 {
			selected = info.Sheets[0].Index
		}
		merged := len(info.MergedSheets) > 1
		if !merged && !options.MergeMatchingSheets && info.SelectedSheetIndex == selected {
			return entry, nil
		}
		if !merged {
			continue
		}
		for _, span := range entry.state.ranges {
			if span.Sheet.Index != selected {
				continue
			}
			if options.MergeMatchingSheets {
				copy := *entry
				copy.document = cloneDocument(entry.document)
				copy.document.Metadata.Workbook.SelectedSheetIndex = selected
				copy.document.Metadata.Workbook.SelectedSheetName = span.Sheet.Name
				copy.document.Metadata.Workbook.SelectedSheetPath = span.Sheet.Path
				return &copy, nil
			}
			start := span.Start
			if start == 0 {
				start = 1
			}
			store, err := entry.state.store.SheetSlice(entry.index, start, max(0, span.Rows-1), span.Columns)
			if err != nil {
				return nil, err
			}
			previewOptions := options
			if previewOptions.HasHeader == nil {
				header := entry.document.Metadata.Dialect.HasHeader
				previewOptions.HasHeader = &header
			}
			doc, err := store.Preview(ctx, path, previewOptions)
			if err != nil {
				_ = store.Close()
				return nil, err
			}
			doc.Metadata.SizeBytes, doc.RowIndex.SizeBytes = entry.document.Metadata.SizeBytes, entry.document.Metadata.SizeBytes
			book := *info
			book.MergedSheets = nil
			book.SelectedSheetIndex, book.SelectedSheetName, book.SelectedSheetPath = selected, span.Sheet.Name, span.Sheet.Path
			book.MissingFormulaCaches, book.AmbiguousNumberFormats = span.MissingFormulaCaches, span.AmbiguousNumberFormats
			doc.Metadata.Workbook = &book
			state := &workbookReadState{store: store, workBytes: span.WorkBytes, processed: span.WorkBytes, missingFormulaCaches: span.MissingFormulaCaches, ambiguousNumberFormats: span.AmbiguousNumberFormats}
			derived := &cachedWorkbook{document: doc, state: state, index: store.Snapshot(), base: entry.base, region: entry.region}
			large.workbookCache = append(large.workbookCache, derived)
			return derived, nil
		}
	}
	return nil, nil
}

func (large *largeReadSession) closeWorkbookCache() error {
	var err error
	for _, entry := range large.workbookCache {
		err = errors.Join(err, entry.state.close())
	}
	large.workbookCache = nil
	return err
}
