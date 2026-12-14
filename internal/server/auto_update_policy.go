package server

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

const maxAutoUpdateBatch = 100

var errAutoUpdateEnrollmentChanged = errors.New("a selected container's automatic update enrollment changed; refresh Workloads and try again")

type autoUpdateResponse struct {
	Enrolled        map[string]store.AutoUpdateEnrollment `json:"enrolled"`
	ScheduleEnabled bool                                  `json:"schedule_enabled"`
	Available       bool                                  `json:"available"`
	Reason          string                                `json:"reason,omitempty"`
}

func (s *Server) autoUpdateEnrollments(c model.Connection) (map[string]store.AutoUpdateEnrollment, error) {
	return s.state.AutoUpdateEnrollments(c, nil)
}

func (s *Server) isAutoUpdateEnrolled(c model.Connection, id, reference string) (bool, error) {
	if !c.CanManageDocker() {
		return false, nil
	}
	enrolled, err := s.autoUpdateEnrollments(c)
	entry, exists := enrolled[id]
	return exists && entry.Reference == reference, err
}

func (s *Server) editAutoUpdate(c model.Connection, edit func(map[string]store.AutoUpdateEnrollment) error) error {
	current, exists := s.state.GetConnection(c.ID)
	if !exists || !current.CreatedAt.Equal(c.CreatedAt) || dockerTargetFingerprint(current) != dockerTargetFingerprint(c) {
		return store.ErrAutoUpdateConnectionChanged
	}
	_, err := s.state.AutoUpdateEnrollments(current, edit)
	return err
}

func (s *Server) recordAutoUpdate(c model.Connection, id, reference, status, detail string) error {
	return s.editAutoUpdate(c, func(enrolled map[string]store.AutoUpdateEnrollment) error {
		if entry, exists := enrolled[id]; exists && entry.Reference == reference {
			now := time.Now().UTC()
			entry.LastAttemptAt, entry.Status, entry.Detail = &now, status, detail
			enrolled[id] = entry
		}
		return nil
	})
}

func (s *Server) rekeyAutoUpdate(c model.Connection, oldID, newID, oldReference, newReference string) (dropped bool, err error) {
	if !fullDockerContainerIDPattern.MatchString(oldID) || !fullDockerContainerIDPattern.MatchString(newID) || oldID == newID || newReference == "" {
		return false, errors.New("automatic update enrollment requires a verified replacement ID and reference")
	}
	err = s.editAutoUpdate(c, func(enrolled map[string]store.AutoUpdateEnrollment) error {
		if entry, exists := enrolled[oldID]; exists && entry.Reference == oldReference {
			delete(enrolled, oldID)
			if newReference == oldReference {
				enrolled[newID] = entry
			} else {
				dropped = true
			}
		}
		return nil
	})
	return dropped && err == nil, err
}

func (s *Server) openAutoUpdateInspector(c model.Connection) (provider.DockerAutoUpdateBatchInspector, func(), string) {
	if !c.CanManageDocker() {
		return nil, nil, "Automatic updates require Manage access on a direct Docker connection."
	}
	runtime, err := s.factory.ProviderFor(c)
	if err != nil {
		return nil, nil, "Could not open the Docker connection."
	}
	closeRuntime := func() {}
	if transport, ok := runtime.(interface{ CloseIdleConnections() }); ok {
		closeRuntime = transport.CloseIdleConnections
	}
	inspector, canInspect := runtime.(provider.DockerAutoUpdateBatchInspector)
	_, canUpdate := runtime.(provider.DockerImageUpdater)
	if !canInspect || !canUpdate {
		closeRuntime()
		return nil, nil, "Automatic updates are unavailable on this connection."
	}
	return inspector, closeRuntime, ""
}

func (s *Server) handleAutoUpdates(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	c, ok := s.state.GetConnection(r.PathValue("id"))
	if !ok || (c.Mode == model.ModeAgent && !s.remoteAgentsEnabled) {
		writeError(w, http.StatusNotFound, "connection not found")
		return
	}
	if !directDocker(c) {
		writeError(w, http.StatusBadRequest, "automatic updates require a direct Docker connection")
		return
	}
	var edits map[string]store.AutoUpdateEnrollment
	var ids []string
	if r.Method == http.MethodPut {
		var req struct {
			ContainerIDs []string `json:"container_ids"`
			Enabled      *bool    `json:"enabled"`
		}
		if !decodeJSON(w, r, 8<<10, &req) {
			return
		}
		if req.Enabled == nil || len(req.ContainerIDs) < 1 || len(req.ContainerIDs) > maxAutoUpdateBatch {
			writeError(w, http.StatusBadRequest, "enabled and between 1 and 100 full Docker container IDs are required")
			return
		}
		ids = req.ContainerIDs
		sort.Strings(ids)
		for i, id := range ids {
			if !fullDockerContainerIDPattern.MatchString(id) || (i > 0 && ids[i-1] == id) {
				writeError(w, http.StatusBadRequest, "container_ids must contain distinct full Docker container IDs")
				return
			}
		}
		if *req.Enabled && !c.CanManageDocker() {
			writeError(w, http.StatusForbidden, "Automatic updates require Manage access on a direct Docker connection")
			return
		}
		release, ok := s.lockDockerMutation(w, c, true)
		if !ok {
			return
		}
		defer release()
		if *req.Enabled {
			inspector, closeRuntime, reason := s.openAutoUpdateInspector(c)
			if inspector == nil {
				writeError(w, http.StatusConflict, reason)
				return
			}
			defer closeRuntime()
			if !s.allowContainerMutation(w, ids...) {
				return
			}
			edits = make(map[string]store.AutoUpdateEnrollment, len(ids))
			verify, cancel := context.WithTimeout(r.Context(), 30*time.Second)
			defer cancel()
			verified, err := inspector.AutoUpdateIdentities(verify, ids)
			if err != nil {
				writeError(w, http.StatusConflict, err.Error())
				return
			}
			for _, id := range ids {
				item := verified[id]
				identity := item.Identity
				if !identity.Running || identity.Reference == "" {
					writeError(w, http.StatusConflict, fmt.Sprintf("Container %.12s requires a verified running image", id))
					return
				}
				edits[id] = store.AutoUpdateEnrollment{Reference: identity.Reference, Name: item.Name, ComposeProject: item.ComposeProject}
			}
			if verify.Err() != nil {
				writeError(w, http.StatusConflict, "Could not verify the selected containers before the request timed out")
				return
			}
		}
	}
	var edit func(map[string]store.AutoUpdateEnrollment) error
	if len(ids) != 0 {
		edit = func(enrolled map[string]store.AutoUpdateEnrollment) error {
			for _, id := range ids {
				entry, enable := edits[id]
				if !enable {
					if _, exists := enrolled[id]; !exists {
						return errAutoUpdateEnrollmentChanged
					}
					delete(enrolled, id)
				} else if previous := enrolled[id]; previous.Reference != entry.Reference {
					enrolled[id] = entry
				}
			}
			return nil
		}
	}
	enrolled, err := s.state.AutoUpdateEnrollments(c, edit)
	if errors.Is(err, store.ErrAutoUpdateConnectionChanged) || errors.Is(err, errAutoUpdateEnrollmentChanged) {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Could not access automatic update enrollments")
		return
	}
	s.imageSchedules.mu.Lock()
	schedule, err := s.scheduleLocked(c)
	scheduleEnabled := err == nil && schedule.state.Enabled
	s.imageSchedules.mu.Unlock()
	reason := ""
	switch {
	case !c.CanManageDocker():
		reason = "Automatic updates require Manage access on a direct Docker connection."
	case c.Docker == nil:
		reason = "Automatic updates require a configured Docker target."
	case err != nil:
		reason = "Could not read the hourly image check schedule."
	}
	writeJSON(w, http.StatusOK, autoUpdateResponse{Enrolled: enrolled, ScheduleEnabled: scheduleEnabled, Available: reason == "", Reason: reason})
}
