package xlsx

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"strings"
	"testing"
)

type countedSharedReader struct {
	*bytes.Reader
	reads   int
	maxRead int
}

func (reader *countedSharedReader) ReadAt(output []byte, offset int64) (int, error) {
	reader.reads++
	reader.maxRead = max(reader.maxRead, len(output))
	return reader.Reader.ReadAt(output, offset)
}

type sharedReaderFunc func([]byte, int64) (int, error)

func (read sharedReaderFunc) ReadAt(data []byte, offset int64) (int, error) {
	return read(data, offset)
}

func TestSharedPagesReaderAtResults(t *testing.T) {
	sentinel := errors.New("backing storage failed")
	for _, test := range []struct {
		name      string
		n         int
		err, want error
	}{
		{"full-eof", 17, io.EOF, nil}, {"short-eof", 16, io.EOF, io.EOF},
		{"short-nil", 16, nil, io.ErrUnexpectedEOF}, {"full-error", 17, sentinel, sentinel},
	} {
		t.Run(test.name, func(t *testing.T) {
			reader := newSharedPageReader(sharedReaderFunc(func(data []byte, _ int64) (int, error) {
				for n := 0; n < test.n; n++ {
					data[n] = 'x'
				}
				return test.n, test.err
			}), 17)
			output := make([]byte, 1)
			if err := reader.readAt(output, 0); !errors.Is(err, test.want) {
				t.Fatal(err)
			}
			if test.want == nil {
				if output[0] != 'x' || len(reader.pages) != 1 {
					t.Fatal("complete EOF read discarded")
				}
			} else if len(reader.pages) != 0 || reader.cachedBytes != 0 || output[0] != 0 {
				t.Fatal("failed page exposed")
			}
		})
	}
}

func TestSharedStringCacheReusesSlotsAndBuffersArchiveReads(t *testing.T) {
	parts := streamTestParts()
	values := make([]string, 1100)
	random := rand.New(rand.NewSource(31))
	const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	var shared strings.Builder
	shared.WriteString("<sst>")
	for index := range values {
		data := make([]byte, 128)
		for column := range data {
			data[column] = letters[random.Intn(len(letters))]
		}
		values[index] = fmt.Sprintf("%d-%s", index, data)
		fmt.Fprintf(&shared, "<si><t>%s</t></si>", values[index])
	}
	shared.WriteString("</sst>")
	parts["xl/sharedStrings.xml"] = shared.String()
	data := zippedWorkbook(t, parts)
	source := &countedSharedReader{Reader: bytes.NewReader(data)}
	book, err := OpenStream(context.Background(), source, int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	if source.maxRead < 64<<10 || source.maxRead > 256<<10 {
		t.Fatal("archive reads are not bounded/buffered", source.maxRead)
	}
	for index := int64(0); index < 1024; index++ {
		if value, err := book.shared.get(index); err != nil || value != values[index] {
			t.Fatal(index, err)
		}
	}
	held, err := book.shared.get(0)
	if err != nil {
		t.Fatal(err)
	}
	oldest := book.shared.lru.Back()
	if oldest.Value.(*sharedCacheEntry).index != 1 {
		t.Fatal("incorrect LRU order")
	}
	if value, err := book.shared.get(1024); err != nil || value != values[1024] {
		t.Fatal(err)
	}
	if book.shared.cache[1024] != oldest || book.shared.cache[1] != nil || book.shared.lru.Len() != 1024 || held != values[0] {
		t.Fatal("slot reuse corrupted cache or returned strings")
	}
	if value, err := book.shared.get(1); err != nil || value != values[1] {
		t.Fatal("evicted value changed", err)
	}
	bytes := 0
	for _, element := range book.shared.cache {
		bytes += len(element.Value.(*sharedCacheEntry).value)
	}
	if bytes != book.shared.cachedBytes || book.SharedStrings().CachedBytes > sharedStringCacheBytes {
		t.Fatal("incorrect reused-slot accounting")
	}
}

func TestSharedPagesBoundariesEvictionAndReadCoalescing(t *testing.T) {
	data := make([]byte, sharedPageCacheBytes+24*sharedPageBytes+17)
	for index := range data {
		data[index] = byte(index*31 + index/251)
	}
	source := &countedSharedReader{Reader: bytes.NewReader(data)}
	reader := newSharedPageReader(source, int64(len(data)))
	check := func(offset, count int) {
		t.Helper()
		output := make([]byte, count)
		if err := reader.readAt(output, int64(offset)); err != nil || !bytes.Equal(output, data[offset:offset+count]) {
			t.Fatal(offset, count, err)
		}
		if reader.cachedBytes > sharedPageCacheBytes || reader.lru.Len() > sharedPageCacheBytes/sharedPageBytes {
			t.Fatal("unbounded pages")
		}
	}
	for offset := 0; offset < sharedPageBytes; offset += 16 {
		check(offset, 16)
	}
	if source.reads != 1 {
		t.Fatal("adjacent offsets were not coalesced", source.reads)
	}
	check(sharedPageBytes-7, 29)
	check(2*sharedPageBytes-1, sharedPageCacheBytes+20)
	check(len(data)-17, 17)
	check(len(data), 0)
	random := rand.New(rand.NewSource(31))
	for n := 0; n < 300; n++ {
		count := random.Intn(2 * sharedPageBytes)
		check(random.Intn(len(data)-count+1), count)
	}
	before := source.reads
	for _, offset := range []int64{-1, int64(len(data)), int64(len(data)) + 1, 1 << 62} {
		if !errors.Is(reader.readAt(make([]byte, 1), offset), io.ErrUnexpectedEOF) {
			t.Fatal("invalid range accepted", offset)
		}
	}
	if source.reads != before {
		t.Fatal("invalid range reached backing file")
	}
}

func TestSharedPagesTruncationIsNotCached(t *testing.T) {
	source := &countedSharedReader{Reader: bytes.NewReader([]byte("short"))}
	reader := newSharedPageReader(source, sharedPageBytes)
	for n := 0; n < 2; n++ {
		if err := reader.readAt(make([]byte, 1), 0); !errors.Is(err, io.EOF) {
			t.Fatal(err)
		}
		if reader.cachedBytes != 0 || len(reader.pages) != 0 {
			t.Fatal("partial page published")
		}
	}
	if source.reads != 2 {
		t.Fatal("failed read reused")
	}
}

func TestSharedPagesInterleavedDictionaryStreams(t *testing.T) {
	const streams = 17
	data := make([]byte, streams*3*sharedPageBytes)
	for index := range data {
		data[index] = byte(index*31 + index/251)
	}
	source := &countedSharedReader{Reader: bytes.NewReader(data)}
	reader := newSharedPageReader(source, int64(len(data)))
	var output [16]byte
	for row := 0; row < 1000; row++ {
		for stream := 0; stream < streams; stream++ {
			offset := stream*3*sharedPageBytes + row*16
			if err := reader.readAt(output[:], int64(offset)); err != nil || !bytes.Equal(output[:], data[offset:offset+16]) {
				t.Fatal(row, stream, err)
			}
		}
	}
	if source.reads > 2*streams {
		t.Fatal("interleaved dictionary pages thrash", source.reads)
	}
}

func TestSharedStringPageCrossingsAndMaximumValue(t *testing.T) {
	values := []string{"", strings.Repeat("a", sharedPageBytes-7), "\u4e2d\u6587", strings.Repeat("b", sharedPageBytes+13), strings.Repeat("z", maxSharedStringBytes)}
	parts := streamTestParts()
	var shared strings.Builder
	shared.WriteString("<sst>")
	for _, value := range values {
		shared.WriteString("<si><t>" + value + "</t></si>")
	}
	shared.WriteString("</sst>")
	parts["xl/sharedStrings.xml"] = shared.String()
	data := zippedWorkbook(t, parts)
	book, err := OpenStream(context.Background(), bytes.NewReader(data), int64(len(data)), t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer book.Close()
	for pass := 0; pass < 2; pass++ {
		for index := len(values) - 1; index >= 0; index-- {
			value, err := book.shared.get(int64(index))
			if err != nil || value != values[index] {
				t.Fatal("value differs", index, err)
			}
			stats := book.SharedStrings()
			if stats.CachedBytes > sharedStringCacheBytes || stats.CachedBytes != book.shared.cachedBytes+book.shared.dataPages.cachedBytes+book.shared.offsetPages.cachedBytes {
				t.Fatal("incorrect cache accounting", stats)
			}
		}
	}
}
