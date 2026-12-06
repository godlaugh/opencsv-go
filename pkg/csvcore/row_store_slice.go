package csvcore

// A sheet slice borrows an immutable completed store. Its owner must retain the
// parent until all slices are closed. No records or offsets are copied to disk.
type rowStoreSlice struct {
	parent       *RowStore
	index        ProgressiveIndex
	start, count int
	closed       bool
}

func (store *RowStore) SheetSlice(index ProgressiveIndex, dataStart, dataRows, columns int) (*RowStore, error) {
	if !index.Complete || index.Rows < 1 || dataStart < 1 || dataRows < 0 || dataStart > index.Rows || dataRows > index.Rows-dataStart {
		return nil, ErrIndexStorage
	}
	view := &RowStore{slice: &rowStoreSlice{parent: store, index: index, start: dataStart, count: dataRows}, columns: columns}
	view.index = ProgressiveIndex{Rows: dataRows + 1, Complete: true, SizeBytes: index.SizeBytes, IndexedBytes: index.IndexedBytes, ProcessedBytes: index.ProcessedBytes}
	return view, nil
}

func (view *rowStoreSlice) mapRows(index ProgressiveIndex, rows []int) ([]int, error) {
	if view.closed || index.Rows != view.count+1 || !index.Complete {
		return nil, ErrIndexStorage
	}
	mapped := make([]int, len(rows))
	for i, row := range rows {
		if row < 0 || row >= index.Rows {
			return nil, ErrIndexStorage
		}
		if row > 0 {
			mapped[i] = view.start + row - 1
		}
	}
	return mapped, nil
}
