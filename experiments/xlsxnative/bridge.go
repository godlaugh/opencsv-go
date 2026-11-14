//go:build xlsxnativebench

// Package xlsxnative is an opt-in decoder prototype, never an application import.
package xlsxnative

/*
#cgo LDFLAGS: -lxml2
#include "bridge.h"
*/
import "C"

import (
	"context"
	"errors"
	"fmt"
	"io"
	"runtime/cgo"
	"unsafe"
)

type Kind int

const (
	RowStart Kind = 1
	Cell     Kind = 2
	RowEnd   Kind = 3
	Shared   Kind = 4
)

// Record owns its strings; later reads cannot mutate previously returned values.
type Record struct {
	Kind                                  Kind
	Reference, Type, Style                string
	Raw, Inline                           string
	Empty, HasValue, HasFormula, HasStyle bool
	Consumed                              int64
}

type inputState struct {
	ctx    context.Context
	source io.Reader
	err    error
	bytes  int64
}

//export opencsv_native_read
func opencsv_native_read(handle C.uintptr_t, buffer *C.char, length C.int) C.int {
	state := cgo.Handle(handle).Value().(*inputState)
	if state.err != nil {
		if errors.Is(state.err, io.EOF) {
			return 0
		}
		return -1
	}
	if err := state.ctx.Err(); err != nil {
		state.err = err
		return -1
	}
	if length <= 0 || buffer == nil {
		state.err = errors.New("invalid native input buffer")
		return -1
	}
	for attempt := 0; attempt < 100; attempt++ {
		if err := state.ctx.Err(); err != nil {
			state.err = err
			return -1
		}
		n, err := state.source.Read(unsafe.Slice((*byte)(unsafe.Pointer(buffer)), int(length)))
		if n < 0 || n > int(length) {
			state.err = errors.New("invalid native source read count")
			return -1
		}
		state.bytes += int64(n)
		state.err = err
		if n > 0 {
			return C.int(n)
		}
		if errors.Is(err, io.EOF) {
			return 0
		}
		if err != nil {
			return -1
		}
		// Zero means EOF to libxml2; transient empty reads are retried here.
	}
	state.err = io.ErrNoProgress
	return -1
}

// Decoder borrows its source. One caller owns Next and Close; cancellation must
// also interrupt an externally blocked source, just as the production reader does.
type Decoder struct {
	native *C.opencsv_native_reader
	input  *inputState
	handle cgo.Handle
}

func New(ctx context.Context, source io.Reader, sharedStrings bool) (*Decoder, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if source == nil {
		return nil, errors.New("nil native XLSX source")
	}
	input := &inputState{ctx: ctx, source: source}
	handle := cgo.NewHandle(input)
	mode := C.int(0)
	if sharedStrings {
		mode = 1
	}
	native := C.opencsv_native_open(C.uintptr_t(handle), mode)
	if native == nil {
		handle.Delete()
		if input.err != nil && !errors.Is(input.err, io.EOF) {
			return nil, input.err
		}
		return nil, errors.New("cannot initialize native XLSX reader")
	}
	return &Decoder{native: native, input: input, handle: handle}, nil
}

func (decoder *Decoder) Next() (Record, error) {
	if decoder.native == nil {
		return Record{}, errors.New("native XLSX reader is closed")
	}
	if err := decoder.input.ctx.Err(); err != nil {
		return Record{}, err
	}
	var record C.opencsv_native_record
	result := C.opencsv_native_next(decoder.native, &record)
	if err := decoder.input.ctx.Err(); err != nil {
		return Record{}, err
	}
	if decoder.input.err != nil && !errors.Is(decoder.input.err, io.EOF) {
		return Record{}, decoder.input.err
	}
	if result < 0 {
		return Record{}, fmt.Errorf("native XLSX: %s", C.GoString(C.opencsv_native_error(decoder.native)))
	}
	if result == 0 {
		return Record{}, io.EOF
	}
	return Record{Kind: Kind(record.kind), Reference: C.GoString(record.reference), Type: C.GoString(record.cell_type),
		Style: C.GoString(record.style), Raw: C.GoStringN(record.raw, record.raw_length),
		Inline: C.GoStringN(record.inline_text, record.inline_length), Empty: record.empty != 0,
		HasValue: record.has_value != 0, HasFormula: record.has_formula != 0, HasStyle: record.has_style != 0, Consumed: int64(record.consumed)}, nil
}

func (decoder *Decoder) BufferBytes() uint64 {
	if decoder.native == nil {
		return 0
	}
	return uint64(C.opencsv_native_buffer_bytes(decoder.native))
}

func (decoder *Decoder) InputBytes() int64 { return decoder.input.bytes }

func (decoder *Decoder) Close() {
	if decoder.native == nil {
		return
	}
	C.opencsv_native_close(decoder.native)
	decoder.native = nil
	decoder.handle.Delete()
}

func Version() string { return C.GoString(C.opencsv_native_version()) }
