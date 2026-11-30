package store

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/Doout/runwake/internal/model"
)

type AutoUpdateEnrollment struct {
	Reference      string     `json:"reference"`
	Name           string     `json:"name,omitempty"`
	ComposeProject string     `json:"compose_project,omitempty"`
	Status         string     `json:"status,omitempty"`
	Detail         string     `json:"detail,omitempty"`
	LastAttemptAt  *time.Time `json:"last_attempt_at,omitempty"`
}

type autoUpdatePolicy struct {
	TargetFingerprint   string                          `json:"target_fingerprint"`
	ConnectionCreatedAt time.Time                       `json:"connection_created_at"`
	Enrollments         map[string]AutoUpdateEnrollment `json:"enrollments"`
}

var ErrAutoUpdateConnectionChanged = errors.New("connection target changed")

func DockerTargetFingerprint(c model.Connection) string {
	// Persist only the hash of the transport configuration.
	target := struct {
		Docker *model.DockerConnection
		SSH    *model.SSHConnection
		Proxy  *model.HTTPProxyConnection
	}{c.Docker, c.SSH, c.HTTPProxy}
	data, _ := json.Marshal(target)
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (s *Store) autoUpdatePolicyPath(id string) string {
	return filepath.Join(s.dir, "auto-updates", fmt.Sprintf("%x.json", sha256.Sum256([]byte(id))))
}

func (s *Store) removeAutoUpdatePolicy(id string) error {
	err := os.Remove(s.autoUpdatePolicyPath(id))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// AutoUpdateEnrollments returns enrollments for the supplied connection target.
// A successful edit replaces the file atomically while holding the store lock.
func (s *Store) AutoUpdateEnrollments(connection model.Connection, edit func(map[string]AutoUpdateEnrollment) error) (map[string]AutoUpdateEnrollment, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.connections[connection.ID]
	if !ok || !current.CreatedAt.Equal(connection.CreatedAt) || !current.UpdatedAt.Equal(connection.UpdatedAt) {
		return nil, ErrAutoUpdateConnectionChanged
	}
	path := s.autoUpdatePolicyPath(connection.ID)
	fingerprint := DockerTargetFingerprint(current)
	policy := autoUpdatePolicy{
		TargetFingerprint: fingerprint, ConnectionCreatedAt: connection.CreatedAt,
		Enrollments: make(map[string]AutoUpdateEnrollment),
	}
	data, readErr := os.ReadFile(s.autoUpdatePolicyPath(connection.ID))
	if readErr == nil {
		var stored autoUpdatePolicy
		if err := json.Unmarshal(data, &stored); err != nil {
			return nil, err
		}
		if stored.TargetFingerprint == fingerprint && stored.ConnectionCreatedAt.Equal(connection.CreatedAt) {
			if stored.Enrollments != nil {
				policy.Enrollments = stored.Enrollments
			}
		} else if err := s.removeAutoUpdatePolicy(connection.ID); err != nil {
			return nil, err
		}
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return nil, readErr
	}
	if edit == nil {
		return policy.Enrollments, nil
	}
	if err := edit(policy.Enrollments); err != nil {
		return nil, err
	}
	if len(policy.Enrollments) == 0 {
		if err := s.removeAutoUpdatePolicy(connection.ID); err != nil {
			return nil, err
		}
		return policy.Enrollments, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if err := writeJSONAtomic(path, policy); err != nil {
		return nil, err
	}
	return policy.Enrollments, nil
}
