//go:build linux || darwin

package storage

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

func ServeController(ctx context.Context, configPath, statePath, socketPath string) error {
	for _, path := range []string{configPath, statePath, socketPath} {
		if !filepath.IsAbs(path) || filepath.Clean(path) != path {
			return errors.New("provide absolute --config, --state and --socket paths")
		}
	}
	if configPath == statePath || configPath == socketPath || statePath == socketPath {
		return errors.New("storage paths must be distinct")
	}
	var c controllerConfig
	if err := readJSON(configPath, &c); err != nil {
		return err
	}
	if err := c.validate(); err != nil {
		return err
	}

	// Hold the lock across stale socket cleanup, state recovery and worker shutdown.
	lock, err := os.OpenFile(statePath+".lock", os.O_CREATE|os.O_RDWR, 0600) // #nosec G304 -- Operator-supplied state path.
	if err != nil {
		return err
	}
	defer func() { _ = lock.Close() }()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return errors.New("cannot lock storage state")
	}
	records, err := loadAllocations(statePath, c)
	if err != nil {
		return err
	}
	if err = saveAllocations(statePath, records); err != nil {
		return err
	}
	lc := net.ListenConfig{}
	if info, statErr := os.Lstat(socketPath); statErr == nil && info.Mode()&os.ModeSocket != 0 {
		conn, dialErr := (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "unix", socketPath)
		if dialErr == nil {
			_ = conn.Close()
			return errors.New("controller socket already in use")
		}
		if !errors.Is(dialErr, syscall.ECONNREFUSED) {
			return dialErr
		}
		if err = os.Remove(socketPath); err != nil {
			return err
		}
	}
	listener, err := lc.Listen(ctx, "unix", socketPath)
	if err != nil {
		return err
	}
	defer func() { _ = listener.Close() }()
	if err = os.Chmod(socketPath, 0660); err != nil {
		return err
	} // #nosec G302 -- Dedicated controller group.
	root, cancel := context.WithCancel(ctx)
	defer cancel()
	b := &broker{ctx: root, path: statePath, config: c, records: records, run: runOperation}
	srv := &http.Server{Handler: b, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
	stop := context.AfterFunc(root, func() { _ = srv.Close() })
	defer stop()
	err = srv.Serve(listener)
	// Synchronize with any request already reserving a slot before waiting.
	b.mu.Lock()
	cancel()
	b.mu.Unlock()
	b.workers.Wait()
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
