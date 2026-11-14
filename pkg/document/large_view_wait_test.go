package document

import (
	"context"
	"errors"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/opencsv/opencsv/pkg/csvcore"
)

type observedViewWaitContext struct {
	context.Context
	entered chan struct{}
	once    sync.Once
}

func (ctx *observedViewWaitContext) Done() <-chan struct{} {
	ctx.once.Do(func() { close(ctx.entered) })
	return ctx.Context.Done()
}

func TestLargeViewStatusWaitLifecycle(t *testing.T) {
	for _, action := range []string{"ready", "cancel", "failed", "stale", "clear", "close", "request-cancel"} {
		t.Run(action, func(t *testing.T) {
			manager := largeTestManager(t)
			gates := holdIndexFiles(manager)
			session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "", csvcore.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			gate := nextHeldFile(t, gates)
			status, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Query: "read-only-value"})
			if err != nil {
				t.Fatal(err)
			}
			waitView(t, manager, status.QueryIdentity, func(s LargeViewStatus) bool { return s.Rows == 159 })
			base, cancel := context.WithCancel(context.Background())
			defer cancel()
			ctx := &observedViewWaitContext{Context: base, entered: make(chan struct{})}
			type result struct {
				status LargeViewStatus
				err    error
			}
			done := make(chan result, 1)
			go func() {
				s, err := manager.WaitLargeViewStatus(ctx, status.QueryIdentity, MaxLargeViewStatusWait)
				done <- result{s, err}
			}()
			select {
			case <-ctx.entered:
			case <-time.After(5 * time.Second):
				t.Fatal("wait never started")
			}
			// Prefix notifications must not turn the bounded wait into rapid polling.
			manager.mu.Lock()
			notifyViewLocked(manager.sessions[session.ID].large.view)
			manager.mu.Unlock()
			select {
			case got := <-done:
				t.Fatal("prefix update ended terminal wait", got)
			case <-time.After(10 * time.Millisecond):
			}
			switch action {
			case "ready":
				close(gate.release)
			case "cancel":
				_, err = manager.CancelLargeFilter(status.QueryIdentity)
			case "failed":
				err = gate.Close()
			case "stale":
				changed := time.Now().Add(time.Hour)
				err = os.Chtimes(session.WorkingPath, changed, changed)
				if err == nil {
					_, err = manager.IndexStatus(session.ID)
				}
			case "clear":
				_, err = manager.ClearLargeView(session.ID, 1)
			case "close":
				_, err = manager.Close(session.ID, true)
			case "request-cancel":
				cancel()
			}
			if err != nil {
				t.Fatal(err)
			}
			var got result
			select {
			case got = <-done:
			case <-time.After(500 * time.Millisecond):
				t.Fatal("terminal/retired/request-cancelled wait did not return")
			}
			switch action {
			case "ready", "cancel", "failed":
				want := map[string]string{"ready": "ready", "cancel": "cancelled", "failed": "failed"}[action]
				if got.err != nil || got.status.State != want || got.status.QueryIdentity != status.QueryIdentity || got.status.TotalFinal != (action == "ready") {
					t.Fatal(got)
				}
				if action == "ready" && got.status.Rows != largeTestRows {
					t.Fatal(got.status)
				}
				immediate := &observedViewWaitContext{Context: context.Background(), entered: make(chan struct{})}
				if next, err := manager.WaitLargeViewStatus(immediate, status.QueryIdentity, MaxLargeViewStatusWait); err != nil || next.State != want {
					t.Fatal(next, err)
				}
				select {
				case <-immediate.entered:
					t.Fatal("terminal status started a wait")
				default:
				}
			case "request-cancel":
				if !errors.Is(got.err, context.Canceled) {
					t.Fatal(got)
				}
				if current, err := manager.LargeViewStatus(status.QueryIdentity); err != nil || current.State != "running" {
					t.Fatal("request cancellation cancelled the filter", current, err)
				}
			case "stale":
				if !errors.Is(got.err, ErrLargeSourceStale) {
					t.Fatal(got)
				}
			default:
				if got.err == nil {
					t.Fatal("retired identity returned a status", got)
				}
			}
		})
	}
}

func TestLargeViewStatusWaitBoundsAndIdentity(t *testing.T) {
	manager := largeTestManager(t)
	gates := holdIndexFiles(manager)
	session, err := manager.OpenPath(largeTestFixture(t), SourceFile, "", csvcore.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_ = nextHeldFile(t, gates)
	source, err := manager.CurrentLargeView(session.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	ctx := &observedViewWaitContext{Context: context.Background(), entered: make(chan struct{})}
	if _, err := manager.WaitLargeViewStatus(ctx, source.QueryIdentity, MaxLargeViewStatusWait); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ctx.entered:
		t.Fatal("inactive source view started a wait")
	default:
	}
	status, err := manager.StartLargeFilter(context.Background(), session.ID, 1, LargeFilterOptions{Query: "read-only-value"})
	if err != nil {
		t.Fatal(err)
	}
	for _, duration := range []time.Duration{-1, MaxLargeViewStatusWait + 1, 1<<63 - 1} {
		if _, err := manager.WaitLargeViewStatus(nil, status.QueryIdentity, duration); err == nil {
			t.Fatal("invalid wait accepted", duration)
		}
	}
	if s, err := manager.WaitLargeViewStatus(nil, status.QueryIdentity, 0); err != nil || s.State != "running" {
		t.Fatal(s, err)
	}
	started := time.Now()
	if s, err := manager.WaitLargeViewStatus(nil, status.QueryIdentity, 20*time.Millisecond); err != nil || s.State != "running" || time.Since(started) < 20*time.Millisecond {
		t.Fatal("bounded progress wait", s, err)
	}
	for _, field := range []string{"document", "generation", "worksheet", "view", "job"} {
		identity := status.QueryIdentity
		switch field {
		case "document":
			identity.DocumentID = "missing"
		case "generation":
			identity.Generation++
		case "worksheet":
			identity.Worksheet = "other"
		case "view":
			identity.ViewVersion++
		case "job":
			identity.JobID++
		}
		if _, err := manager.WaitLargeViewStatus(nil, identity, MaxLargeViewStatusWait); err == nil {
			t.Fatal("invalid identity accepted", field)
		}
	}
	deadline, cancel := context.WithTimeout(context.Background(), time.Millisecond)
	defer cancel()
	if _, err := manager.WaitLargeViewStatus(deadline, status.QueryIdentity, MaxLargeViewStatusWait); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}
