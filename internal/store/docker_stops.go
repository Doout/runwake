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

type DockerStop struct {
	StartedAt  time.Time `json:"started_at"`
	FinishedAt time.Time `json:"finished_at"`
}
type dockerStops struct {
	Target    string                `json:"target"`
	CreatedAt time.Time             `json:"created_at"`
	Stops     map[string]DockerStop `json:"stops"`
}

func (s *Store) dockerStopsPath(id string) string {
	return filepath.Join(s.dir, "docker-stops", fmt.Sprintf("%x.json", sha256.Sum256([]byte(id))))
}
func (s *Store) removeDockerStops(id string) error {
	err := os.Remove(s.dockerStopsPath(id))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}
func (s *Store) DockerStops(c model.Connection, edit func(map[string]DockerStop)) (map[string]DockerStop, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.connections[c.ID]
	if !ok || !current.CreatedAt.Equal(c.CreatedAt) || !current.UpdatedAt.Equal(c.UpdatedAt) {
		return nil, ErrAutoUpdateConnectionChanged
	}
	p := dockerStops{Target: DockerTargetFingerprint(current), CreatedAt: current.CreatedAt, Stops: map[string]DockerStop{}}
	data, err := os.ReadFile(s.dockerStopsPath(c.ID))
	if err == nil {
		var saved dockerStops
		if err = json.Unmarshal(data, &saved); err != nil {
			return nil, err
		}
		if saved.Target == p.Target && saved.CreatedAt.Equal(p.CreatedAt) && saved.Stops != nil {
			p.Stops = saved.Stops
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	if edit != nil {
		edit(p.Stops)
		if len(p.Stops) == 0 {
			if err = s.removeDockerStops(c.ID); err != nil {
				return nil, err
			}
		} else {
			if err = os.MkdirAll(filepath.Dir(s.dockerStopsPath(c.ID)), 0700); err != nil {
				return nil, err
			}
			if err = writeJSONAtomic(s.dockerStopsPath(c.ID), p); err != nil {
				return nil, err
			}
		}
	}
	return p.Stops, nil
}
