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
	Window              *model.AutoUpdateWindow         `json:"window,omitempty"`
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
	var result map[string]AutoUpdateEnrollment
	err := s.editAutoUpdatePolicy(connection, edit != nil, func(policy *autoUpdatePolicy) error {
		if edit != nil {
			if err := edit(policy.Enrollments); err != nil {
				return err
			}
		}
		result = policy.Enrollments
		return nil
	})
	return result, err
}

// AutoUpdateWindow returns the saved window, or nil when unrestricted.
func (s *Store) AutoUpdateWindow(connection model.Connection) (*model.AutoUpdateWindow, error) {
	var window *model.AutoUpdateWindow
	err := s.editAutoUpdatePolicy(connection, false, func(policy *autoUpdatePolicy) error {
		window = policy.Window
		return nil
	})
	return window, err
}

// SetAutoUpdateWindow atomically updates the window while preserving enrollments.
func (s *Store) SetAutoUpdateWindow(connection model.Connection, window *model.AutoUpdateWindow) error {
	if window != nil {
		if err := window.Validate(); err != nil {
			return err
		}
		windowCopy := *window
		window = &windowCopy
	}
	return s.editAutoUpdatePolicy(connection, true, func(policy *autoUpdatePolicy) error {
		policy.Window = window
		return nil
	})
}

func (s *Store) editAutoUpdatePolicy(connection model.Connection, write bool, edit func(*autoUpdatePolicy) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.connections[connection.ID]
	if !ok || !current.CreatedAt.Equal(connection.CreatedAt) || !current.UpdatedAt.Equal(connection.UpdatedAt) {
		return ErrAutoUpdateConnectionChanged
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
			return err
		}
		if stored.TargetFingerprint == fingerprint && stored.ConnectionCreatedAt.Equal(connection.CreatedAt) {
			policy.Window = stored.Window
			if stored.Enrollments != nil {
				policy.Enrollments = stored.Enrollments
			}
		} else if err := s.removeAutoUpdatePolicy(connection.ID); err != nil {
			return err
		}
	} else if !errors.Is(readErr, os.ErrNotExist) {
		return readErr
	}
	if err := edit(&policy); err != nil {
		return err
	}
	if !write {
		return nil
	}
	if len(policy.Enrollments) == 0 && policy.Window == nil {
		if err := s.removeAutoUpdatePolicy(connection.ID); err != nil {
			return err
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if err := writeJSONAtomic(path, policy); err != nil {
		return err
	}
	return nil
}
