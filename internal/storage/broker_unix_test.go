//go:build linux || darwin

package storage

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestControllerSocket(t *testing.T) {
	dir, err := os.MkdirTemp("/tmp", "rw-") //nolint:usetesting // macOS test paths can exceed the Unix socket path limit.
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = os.RemoveAll(dir) }()
	socket := filepath.Join(dir, "api.sock")
	config := filepath.Join(dir, "nodes.json")
	state := filepath.Join(dir, "state.json")
	if err = os.WriteFile(config, []byte(`{"nodes":[{"id":"node1","target":"user@node1","uid":1001,"ports":[22050]}]}`), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- ServeController(ctx, config, state, socket) }()
	for {
		info, statErr := os.Stat(socket)
		if statErr == nil && info.Mode().Perm() == 0660 {
			break
		}
		select {
		case err = <-done:
			t.Fatalf("controller exited: %v", err)
		case <-ctx.Done():
			t.Fatal("socket not ready")
		case <-time.After(10 * time.Millisecond):
		}
	}
	if err = ServeController(ctx, config, state, filepath.Join(dir, "other.sock")); err == nil {
		t.Fatal("second controller accepted")
	}
	client := http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://controller/v1/storage", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatal(resp.StatusCode)
	}
	cancel()
	if err = <-done; err != nil {
		t.Fatal(err)
	}
	if info, statErr := os.Stat(state); statErr != nil || info.Mode().Perm() != 0600 {
		t.Fatal(info, statErr)
	}
}
