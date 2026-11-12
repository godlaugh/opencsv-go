package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/opencsv/opencsv/pkg/queryview"
)

func diagnoseWideRecovery(ctx context.Context, root string) (_ map[string]any, err error) {
	store, err := queryview.New(ctx, root, 1)
	if err != nil {
		return nil, err
	}
	defer func() { err = errors.Join(err, store.Close()) }()
	const count = 20000
	prefix := strings.Repeat("x", 8192)
	started := time.Now()
	for row := count; row > 0; row-- {
		key := queryview.Key(fmt.Sprintf("%skey-%06d", prefix, row), queryview.Text, false)
		if err := store.Append(ctx, int64(row), key); err != nil {
			return nil, err
		}
	}
	prepareMs := float64(time.Since(started)) / float64(time.Millisecond)
	spill, err := store.DiskBytes()
	if err != nil {
		return nil, err
	}
	if spill == 0 {
		return nil, errors.New("expected real native spill")
	}
	sealing := time.Now()
	if err := store.Seal(ctx); err != nil {
		return nil, err
	}
	sealMs := float64(time.Since(sealing)) / float64(time.Millisecond)
	totalMs := float64(time.Since(started)) / float64(time.Millisecond)
	if store.Info().RecoveryEngine != "sqlite" {
		return nil, errors.New("wide fixture did not exercise memory recovery")
	}
	for start := int64(0); start < count; start += 160 {
		rows, err := store.Window(start, 160)
		if err != nil {
			return nil, err
		}
		for offset, source := range rows {
			if source != start+int64(offset)+1 {
				return nil, fmt.Errorf("complete order mismatch at %d: %d", start+int64(offset), source)
			}
		}
	}
	sealedBytes, err := store.DiskBytes()
	if err != nil {
		return nil, err
	}
	if sealedBytes != count*8 {
		return nil, fmt.Errorf("unexpected sealed storage: %d", sealedBytes)
	}
	return map[string]any{"experiment": "wide-key-memory-recovery", "rows": count, "keyPrefixBytes": len(prefix),
		"prepareMs": prepareMs, "sealMs": sealMs, "totalMs": totalMs, "engine": store.Info(),
		"nativeSpillBeforeSeal": spill, "sealedBytes": sealedBytes, "verifiedRows": count, "acceptance": false}, nil
}
