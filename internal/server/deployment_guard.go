package server

import (
	"errors"
	"net/http"
	"strings"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
)

// The deployment controller also holds the ordinary Docker mutation lock. Track
// its connection separately so access can still be revoked during ordinary jobs.
func (s *Server) lockDeploymentConnection(w http.ResponseWriter, id string) (func(), bool) {
	if _, busy := s.deploymentConnections.LoadOrStore(id, true); busy {
		writeError(w, http.StatusLocked, "A deployment or connection change is in progress")
		return nil, false
	}
	return func() { s.deploymentConnections.Delete(id) }, true
}

func (s *Server) lockDeploymentMutation(w http.ResponseWriter, c model.Connection) (func(), bool) {
	done, ok := s.lockDeploymentConnection(w, c.ID)
	if !ok {
		return nil, false
	}
	release, ok := s.lockDockerMutation(w, c, true)
	if !ok {
		done()
		return nil, false
	}
	return func() {
		release()
		done()
	}, true
}

func deploymentPlacements(d model.Deployment) []model.DeploymentPlacement {
	placements := []model.DeploymentPlacement{d.Placement}
	if d.Pending != nil {
		placements = append(placements, *d.Pending)
	}
	return append(placements, d.Retained...)
}

func (s *Server) allowConnectionDelete(w http.ResponseWriter, id string) bool {
	apps, err := s.state.ListDeployments()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Could not verify deployment placements")
		return false
	}
	for _, app := range apps {
		if app.Status == "retired" {
			continue
		}
		for _, p := range deploymentPlacements(app) {
			if p.ConnectionID == id {
				writeError(w, http.StatusConflict, "This connection is used by a Runwake deployment")
				return false
			}
		}
	}
	return true
}

// Immutable IDs also identify managed copies reached through another connection
// to the same daemon. Runtime label checks cover unrecorded container IDs.
func (s *Server) checkUnmanagedContainers(ids []string) error {
	apps, err := s.state.ListDeployments()
	if err != nil {
		return errors.New("could not verify deployment placements")
	}
	for _, app := range apps {
		if app.Status == "retired" {
			continue
		}
		for _, p := range deploymentPlacements(app) {
			for _, id := range ids {
				if id != "" && strings.HasPrefix(p.Instance.ContainerID, id) {
					return dockerapi.ErrDeploymentOwned
				}
			}
		}
	}
	return nil
}

func (s *Server) allowContainerMutation(w http.ResponseWriter, ids ...string) bool {
	if err := s.checkUnmanagedContainers(ids); err != nil {
		writeError(w, http.StatusConflict, err.Error())
		return false
	}
	return true
}
