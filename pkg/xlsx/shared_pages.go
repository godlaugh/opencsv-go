package xlsx

import (
	"container/list"
	"errors"
	"io"
)

const sharedPageBytes = 16 << 10
const sharedPageCacheBytes = 1 << 20

// The dictionary is immutable after publication. Its single decoder owner can
// reuse pages without locks, matching StreamWorkbook's existing ownership rule.
type sharedPageReader struct {
	source      io.ReaderAt
	size        int64
	pages       map[int64]*list.Element
	lru         list.List
	cachedBytes int
}

type sharedPage struct {
	number int64
	data   []byte
}

func newSharedPageReader(source io.ReaderAt, size int64) *sharedPageReader {
	return &sharedPageReader{source: source, size: size, pages: make(map[int64]*list.Element)}
}

func (reader *sharedPageReader) readAt(output []byte, offset int64) error {
	if offset < 0 || offset > reader.size || int64(len(output)) > reader.size-offset {
		return io.ErrUnexpectedEOF
	}
	for len(output) > 0 {
		number := offset / sharedPageBytes
		element := reader.pages[number]
		if element == nil {
			length := int(min(int64(sharedPageBytes), reader.size-number*sharedPageBytes))
			var data []byte
			if reader.cachedBytes+sharedPageBytes > sharedPageCacheBytes {
				oldest := reader.lru.Back()
				page := oldest.Value.(*sharedPage)
				data = page.data[:length]
				delete(reader.pages, page.number)
				reader.lru.Remove(oldest)
				reader.cachedBytes -= cap(data)
			} else {
				data = make([]byte, length, sharedPageBytes)
			}
			n, err := reader.source.ReadAt(data, number*sharedPageBytes)
			if err != nil && !(n == len(data) && errors.Is(err, io.EOF)) {
				return err
			}
			if n != len(data) {
				return io.ErrUnexpectedEOF
			}
			element = reader.lru.PushFront(&sharedPage{number: number, data: data})
			reader.pages[number] = element
			reader.cachedBytes += cap(data)
		} else {
			reader.lru.MoveToFront(element)
		}
		data := element.Value.(*sharedPage).data
		n := copy(output, data[int(offset%sharedPageBytes):])
		output, offset = output[n:], offset+int64(n)
	}
	return nil
}
