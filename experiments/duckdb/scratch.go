package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type scratchMetrics struct {
	IntervalMs       int64   `json:"intervalMs"`
	Samples          int     `json:"samples"`
	MaximumGapMs     float64 `json:"maximumGapMs"`
	PeakLogicalBytes int64   `json:"peakSampledLogicalBytes"`
	PeakSpillBytes   int64   `json:"peakSampledSpillBytes"`
}

type scratchSampler struct {
	stop    chan struct{}
	done    chan struct{}
	metrics scratchMetrics
	err     error
}

func startScratchSampler(root, spill string) *scratchSampler {
	s := &scratchSampler{stop: make(chan struct{}), done: make(chan struct{}), metrics: scratchMetrics{IntervalMs: 100}}
	go func() {
		defer close(s.done)
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		previous := time.Now()
		sample := func() {
			now := time.Now()
			s.metrics.MaximumGapMs = max(s.metrics.MaximumGapMs, float64(now.Sub(previous))/float64(time.Millisecond))
			previous = now
			var total, spilled int64
			err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
				if os.IsNotExist(err) {
					return nil
				}
				if err != nil || entry.IsDir() {
					return err
				}
				info, err := entry.Info()
				if os.IsNotExist(err) {
					return nil
				}
				if err != nil {
					return err
				}
				total += info.Size()
				if strings.HasPrefix(path, spill+string(os.PathSeparator)) {
					spilled += info.Size()
				}
				return nil
			})
			s.err = errors.Join(s.err, err)
			s.metrics.Samples++
			s.metrics.PeakLogicalBytes = max(s.metrics.PeakLogicalBytes, total)
			s.metrics.PeakSpillBytes = max(s.metrics.PeakSpillBytes, spilled)
		}
		sample()
		for {
			select {
			case <-ticker.C:
				sample()
			case <-s.stop:
				sample()
				return
			}
		}
	}()
	return s
}

func (s *scratchSampler) Stop() (scratchMetrics, error) {
	close(s.stop)
	<-s.done
	return s.metrics, s.err
}
