package bytesource

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func rangeContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func TestRangesMissingBytesAndImmutablePublication(t *testing.T) {
	ctx := rangeContext(t)
	source, err := NewRanges(t.TempDir(), 10000)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	reader, err := source.Open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	result := make(chan error, 1)
	data := make([]byte, 10001)
	go func() {
		n, err := reader.ReadAt(data, 0)
		if n != 10000 || err != io.EOF {
			result <- errors.New("incorrect complete source boundary")
			return
		}
		result <- nil
	}()
	requests, err := source.Next(ctx)
	if err != nil || len(requests) != 1 || requests[0] != (Request{Block: 0, Offset: 0, Length: 10000}) {
		t.Fatalf("requests=%v error=%v", requests, err)
	}
	for _, length := range []int{9999, 10001} {
		err := source.Write(ctx, 0, io.NopCloser(strings.NewReader(strings.Repeat("x", length))))
		if err == nil || source.Status().Received != 0 || source.Status().Sealed {
			t.Fatal("published invalid body", err)
		}
		select {
		case <-result:
			t.Fatal("unpublished bytes became readable")
		default:
		}
	}
	if err := source.Write(ctx, 0, io.NopCloser(strings.NewReader(strings.Repeat("a", 10000)))); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(data[:10000], bytes.Repeat([]byte{'a'}, 10000)) {
		t.Fatal("incorrect published bytes")
	}
	if err := source.Write(ctx, 0, io.NopCloser(strings.NewReader(strings.Repeat("b", 10000)))); !errors.Is(err, ErrAvailable) {
		t.Fatal("overwrote immutable block", err)
	}
	if !source.Status().Sealed || source.Status().Received != 10000 {
		t.Fatal(source.Status())
	}
	requests, err = source.Next(ctx)
	if err != nil || len(requests) != 0 {
		t.Fatal("sealed demand", requests, err)
	}
}

func TestRangesTailBeforePrefixAndSourceSafeCleanup(t *testing.T) {
	ctx := rangeContext(t)
	root := t.TempDir()
	keep := filepath.Join(root, "keep.csv")
	if err := os.WriteFile(keep, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	source, err := NewRanges(root, 2*BlockBytes+32)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	reader, err := source.Open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	tail := make([]byte, 32)
	result := make(chan error, 1)
	go func() { _, err := reader.ReadAt(tail, 2*BlockBytes); result <- err }()
	requests, err := source.Next(ctx)
	if err != nil || len(requests) != 1 || requests[0].Block != 2 {
		t.Fatal("tail request blocked on prefix", requests, err)
	}
	if err := source.Write(ctx, 2, io.NopCloser(strings.NewReader(strings.Repeat("z", 32)))); err != nil {
		t.Fatal(err)
	}
	if err := <-result; err != nil || string(tail) != strings.Repeat("z", 32) {
		t.Fatal("tail read failed", err)
	}
	if source.Status().Sealed || source.Status().Received != 32 {
		t.Fatal("partial source falsely sealed")
	}
	go func() { _, err := reader.ReadAt(tail, 0); result <- err }()
	if _, err := source.Next(ctx); err != nil {
		t.Fatal(err)
	}
	if err := reader.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatal("pending read did not cancel", err)
	}
	if err := source.Close(); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(root)
	if err != nil || len(entries) != 1 || entries[0].Name() != "keep.csv" {
		t.Fatal("incorrect cleanup", entries, err)
	}
	if _, err := source.Open(ctx); !errors.Is(err, ErrClosed) {
		t.Fatal("closed source admitted reader", err)
	}
}

func TestRangesCloseJoinsBlockedUpload(t *testing.T) {
	ctx := rangeContext(t)
	source, err := NewRanges(t.TempDir(), 1000)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	reader, err := source.Open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	readDone := make(chan error, 1)
	go func() { defer reader.Close(); _, err := reader.ReadAt(make([]byte, 1), 0); readDone <- err }()
	if _, err := source.Next(ctx); err != nil {
		t.Fatal(err)
	}
	input, output := io.Pipe()
	defer output.Close()
	writeDone := make(chan error, 1)
	go func() { writeDone <- source.Write(ctx, 0, input) }()
	deadline := time.Now().Add(time.Second)
	for {
		source.mu.Lock()
		writing := source.writing[0]
		source.mu.Unlock()
		if writing {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("upload did not enter")
		}
		time.Sleep(time.Millisecond)
	}
	closed := make(chan error, 1)
	go func() { closed <- source.Close() }()
	select {
	case err := <-closed:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("close did not join readers and uploads")
	}
	if err := <-writeDone; !errors.Is(err, ErrClosed) {
		t.Fatal("blocked upload not aborted", err)
	}
	if err := <-readDone; err == nil {
		t.Fatal("missing data read succeeded")
	}
	if source.Status().Sealed || source.Status().Received != 0 {
		t.Fatal("aborted upload was published")
	}
}

func TestRangesRejectUnrequestedAndOutOfBoundsWrites(t *testing.T) {
	source, err := NewRanges(t.TempDir(), 10)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	for _, block := range []int64{-1, 0, 1} {
		if err := source.Write(context.Background(), block, io.NopCloser(strings.NewReader("0123456789"))); err == nil {
			t.Fatal("accepted invalid write", block)
		}
	}
}

func TestRangesProactiveRequestsRemainBoundedAndImmutable(t *testing.T) {
	ctx := rangeContext(t)
	source, err := NewRanges(t.TempDir(), (maxPending+1)*BlockBytes)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	for _, block := range []int64{-1, maxPending + 1} {
		if err := source.RequestBlock(block); err == nil {
			t.Fatal("accepted out-of-bounds request", block)
		}
	}
	for block := int64(0); block < maxPending; block++ {
		if err := source.RequestBlock(block); err != nil {
			t.Fatal(err)
		}
	}
	if err := source.RequestBlock(0); err != nil {
		t.Fatal("duplicate pending request consumed another slot", err)
	}
	if err := source.RequestBlock(maxPending); err == nil {
		t.Fatal("exceeded pending request limit")
	}
	requests, err := source.Next(ctx)
	if err != nil || len(requests) != 4 || len(source.pending) != maxPending {
		t.Fatal("incorrect pending requests", len(requests), err)
	}
	data := bytes.Repeat([]byte{'a'}, int(BlockBytes))
	if err := source.Write(ctx, 0, io.NopCloser(bytes.NewReader(data))); err != nil {
		t.Fatal(err)
	}
	if err := source.RequestBlock(maxPending); err != nil {
		t.Fatal("published block did not release its pending slot", err)
	}
	if err := source.RequestBlock(0); err != nil {
		t.Fatal("immutable published block cannot be retried", err)
	}
	if err := source.Write(ctx, 0, io.NopCloser(strings.NewReader("replacement"))); !errors.Is(err, ErrAvailable) {
		t.Fatal("overwrote published proactive block", err)
	}
	if source.Status().Received != BlockBytes || source.Status().Sealed {
		t.Fatal("incorrect partial publication", source.Status())
	}
	if err := source.Close(); err != nil {
		t.Fatal(err)
	}
	if err := source.RequestBlock(1); !errors.Is(err, ErrClosed) {
		t.Fatal("closed source admitted proactive request", err)
	}
}
