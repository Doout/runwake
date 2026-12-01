package store

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/Doout/runwake/internal/imageregistry"
)

// A connection's hourly inventory is replaced atomically after each pass.
type ImageCheckSchedule struct {
	LastWindowOccurrence string                          `json:"last_window_occurrence,omitempty"`
	TargetFingerprint    string                          `json:"target_fingerprint"`
	ConnectionCreatedAt  time.Time                       `json:"connection_created_at"`
	ConnectionUpdatedAt  time.Time                       `json:"connection_updated_at"`
	Enabled              bool                            `json:"enabled"`
	LastCheckedAt        *time.Time                      `json:"last_checked_at,omitempty"`
	NextCheckAt          *time.Time                      `json:"next_check_at,omitempty"`
	Error                string                          `json:"error,omitempty"`
	Results              map[string]imageregistry.Result `json:"results"`
}

func (s *Store) imageCheckSchedulePath(id string) string {
	return filepath.Join(s.dir, "image-check-schedules", fmt.Sprintf("%x.json", sha256.Sum256([]byte(id))))
}

func (s *Store) ReadImageCheckSchedule(id string) (ImageCheckSchedule, bool, error) {
	var schedule ImageCheckSchedule
	data, err := os.ReadFile(s.imageCheckSchedulePath(id))
	if errors.Is(err, os.ErrNotExist) {
		return schedule, false, nil
	}
	if err != nil {
		return schedule, false, err
	}
	err = json.Unmarshal(data, &schedule)
	return schedule, err == nil, err
}

func (s *Store) SaveImageCheckSchedule(id string, schedule ImageCheckSchedule) error {
	path := s.imageCheckSchedulePath(id)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return writeJSONAtomic(path, schedule)
}

func (s *Store) RemoveImageCheckSchedule(id string) error {
	err := os.Remove(s.imageCheckSchedulePath(id))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
