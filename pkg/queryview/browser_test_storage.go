//go:build opencsv_browser_test

package queryview

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

type BrowserTestStoreState struct {
	Dir                  string
	Closed, NativeClosed bool
	DiskBytes            int64
	Permission           *BrowserTestPermissionState
}

type BrowserTestPermissionState struct {
	Gate         string `json:"gate"`
	Link         string `json:"link"`
	Alias        string `json:"alias"`
	Target       string `json:"target"`
	DeniedMode   uint32 `json:"deniedMode"`
	Denied       bool   `json:"denied"`
	Restored     bool   `json:"restored"`
	Removed      bool   `json:"removed"`
	CleanupError string `json:"cleanupError,omitempty"`
}

type browserPermissionGate struct {
	state BrowserTestPermissionState
	err   error
	root  string
}

func (gate *browserPermissionGate) cleanupError(err error) {
	if err != nil {
		gate.err = errors.Join(gate.err, err)
		gate.state.CleanupError = gate.err.Error()
	}
}

func (gate *browserPermissionGate) restore() {
	if gate.state.Restored {
		return
	}
	err := os.Chmod(gate.state.Gate, 0700)
	gate.cleanupError(err)
	gate.state.Restored = err == nil
}

func (gate *browserPermissionGate) remove() {
	gate.restore()
	if err := os.Remove(gate.state.Link); !errors.Is(err, os.ErrNotExist) {
		gate.cleanupError(err)
	}
	err := os.Remove(gate.state.Gate)
	gate.cleanupError(err)
	gate.state.Removed = err == nil
}

func newBrowserPermissionGate(root, parent string) (*browserPermissionGate, error) {
	if !filepath.IsAbs(parent) {
		return nil, errors.New("permission gate requires an explicit absolute test root")
	}
	if root == "" {
		root = os.TempDir()
	}
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(parent, "native-permission-*")
	if err != nil {
		return nil, err
	}
	gate := &browserPermissionGate{root: root, state: BrowserTestPermissionState{Gate: dir, Link: filepath.Join(dir, "scratch")}}
	if err := os.Symlink(root, gate.state.Link); err != nil {
		gate.remove()
		return nil, errors.Join(err, gate.err)
	}
	return gate, nil
}

func (gate *browserPermissionGate) bind(store *Store) error {
	target, err := filepath.EvalSymlinks(store.dir)
	if err != nil || filepath.Dir(target) != gate.root {
		return errors.Join(errors.New("native permission alias escaped owned scratch"), err)
	}
	gate.state.Alias = filepath.Join(store.dir, "spill")
	gate.state.Target = filepath.Join(target, "spill")
	return os.Mkdir(gate.state.Target, 0700)
}

func (gate *browserPermissionGate) deny() error {
	if err := os.Chmod(gate.state.Gate, 0600); err != nil {
		return err
	}
	info, err := os.Stat(gate.state.Gate)
	if err != nil {
		return err
	}
	gate.state.DeniedMode = uint32(info.Mode().Perm())
	file, denied := os.OpenFile(filepath.Join(gate.state.Alias, "permission-probe"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if file != nil {
		_ = file.Close()
	}
	if !errors.Is(denied, syscall.EACCES) {
		return errors.Join(errors.New("native permission alias did not enforce EACCES"), denied)
	}
	gate.state.Denied = true
	return nil
}

// NewBrowserTestStore changes only owned scratch permissions or an engine-local
// spill quota. Native memory/thread limits are unchanged. Excluded from normal builds.
func NewBrowserTestStore(ctx context.Context, root string, keys int, failure, permissionRoot string, wrap func(*os.File) io.Writer, observe func(BrowserTestStoreState)) (*Store, error) {
	var gate *browserPermissionGate
	var err error
	if failure == "permission-path" {
		gate, err = newBrowserPermissionGate(root, permissionRoot)
		if err != nil {
			return nil, err
		}
		root = gate.state.Link
	}
	store, err := New(ctx, root, keys)
	if err != nil {
		if gate != nil {
			gate.remove()
			err = errors.Join(err, gate.err)
		}
		return nil, err
	}
	if gate != nil {
		if err := gate.bind(store); err != nil {
			closeErr := store.Close()
			gate.remove()
			return nil, errors.Join(err, closeErr, gate.err)
		}
	}
	store.wrapView = wrap
	publish := func(closed bool) {
		if observe != nil {
			state := BrowserTestStoreState{Dir: store.dir, Closed: closed}
			if closed {
				state.NativeClosed = store.conn == nil && store.connector == nil && store.appender == nil
			} else {
				state.DiskBytes, _ = store.DiskBytes()
			}
			if gate != nil {
				permission := gate.state
				state.Permission = &permission
				state.Dir = filepath.Dir(gate.state.Target)
			}
			observe(state)
		}
	}
	store.observeClose = func(closed bool) {
		if gate != nil {
			if closed {
				gate.remove()
			} else {
				gate.restore()
			}
		}
		publish(closed)
	}
	publish(false)
	switch failure {
	case "":
	case "permission":
		err = os.Mkdir(filepath.Join(store.dir, "spill"), 0500)
	case "permission-path":
		err = gate.deny()
		publish(false)
	case "quota":
		_, err = store.conn.ExecContext(ctx, "SET max_temp_directory_size = '4MiB'", nil)
	default:
		err = errors.New("unknown native test fault")
	}
	if err != nil {
		err = errors.Join(err, store.Close())
		if gate != nil {
			err = errors.Join(err, gate.err)
		}
		return nil, err
	}
	return store, nil
}
