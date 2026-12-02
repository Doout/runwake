package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

type storedSession struct {
	Key     string    `json:"key"`
	Admin   string    `json:"admin"`
	Expires time.Time `json:"expires"`
}
type sessionFile struct {
	Version  int             `json:"version"`
	Sessions []storedSession `json:"sessions"`
}

func loadSessions(path string) (map[[sha256.Size]byte]session, error) {
	result := make(map[[sha256.Size]byte]session)
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return result, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0) {
		return nil, errors.New("invalid session file permissions")
	}
	f, err := os.Open(path) //nolint:gosec // Path is derived from the configured data directory.
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, (64<<10)+1))
	if err != nil {
		return nil, err
	}
	var file sessionFile
	if err := json.Unmarshal(data, &file); len(data) > 64<<10 || err != nil || file.Version != 1 || len(file.Sessions) > maxSessions {
		return nil, errors.New("invalid session file")
	}
	for _, entry := range file.Sessions {
		key, err := hex.DecodeString(entry.Key)
		if err != nil || len(key) != sha256.Size {
			return nil, errors.New("invalid session key")
		}
		admin, err := hex.DecodeString(entry.Admin)
		if err != nil || len(admin) != sha256.Size || entry.Expires.IsZero() {
			return nil, errors.New("invalid session record")
		}
		var k, fingerprint [sha256.Size]byte
		copy(k[:], key)
		copy(fingerprint[:], admin)
		if _, exists := result[k]; exists {
			return nil, errors.New("duplicate session key")
		}
		if time.Now().Before(entry.Expires) {
			ctx, stop := context.WithCancel(context.Background())
			result[k] = session{ctx: ctx, stop: stop, expires: entry.Expires, admin: fingerprint}
		}
	}
	return result, nil
}

func saveSessions(path string, sessions map[[sha256.Size]byte]session) error {
	file := sessionFile{Version: 1, Sessions: make([]storedSession, 0, len(sessions))}
	for key, s := range sessions {
		if s.ctx.Err() == nil && time.Now().Before(s.expires) {
			file.Sessions = append(file.Sessions, storedSession{Key: hex.EncodeToString(key[:]), Admin: hex.EncodeToString(s.admin[:]), Expires: s.expires})
		}
	}
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".sessions-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(f.Name()) }()
	if err = json.NewEncoder(f).Encode(file); err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return err
	}
	if runtime.GOOS == "windows" {
		return nil
	}
	d, err := os.Open(dir) //nolint:gosec // Directory is derived from the configured data directory.
	if err != nil {
		return err
	}
	defer func() { _ = d.Close() }()
	if err := d.Sync(); err != nil {
		return fmt.Errorf("sync session directory: %w", err)
	}
	return nil
}
