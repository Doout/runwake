package server

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

var dockerContainerIDPattern = regexp.MustCompile(`^[a-f0-9]{12,64}$`)
var fullDockerContainerIDPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

type dockerComposeRestartRequest struct {
	Project        string `json:"project"`
	TimeoutSeconds *int   `json:"timeout_seconds,omitempty"`
}

func (s *Server) handleDockerContainerStart(w http.ResponseWriter, r *http.Request) {
	s.handleDockerContainerLifecycle(w, r, "start")
}

func (s *Server) handleDockerContainerStop(w http.ResponseWriter, r *http.Request) {
	s.handleDockerContainerLifecycle(w, r, "stop")
}

func (s *Server) handleDockerContainerLifecycle(w http.ResponseWriter, r *http.Request, action string) {
	controller, connection, ok := s.dockerController(w, r.PathValue("id"))
	if !ok {
		return
	}
	lifecycle, ok := controller.(provider.DockerContainerLifecycle)
	if !ok {
		writeError(w, http.StatusNotImplemented, "Docker container lifecycle actions are not supported by this connection")
		return
	}
	containerID := strings.ToLower(strings.TrimSpace(r.PathValue("container_id")))
	if !fullDockerContainerIDPattern.MatchString(containerID) {
		writeError(w, http.StatusBadRequest, "a full Docker container ID is required")
		return
	}
	timeoutSeconds := 0
	if action == "stop" {
		var err error
		timeoutSeconds, err = dockerActionTimeout(r.URL.Query().Get("timeout_seconds"))
		if err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	releaseMutation, ok := s.lockDockerMutation(w, connection, false)
	if !ok {
		return
	}
	defer releaseMutation()
	if !s.allowContainerMutation(w, containerID) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(timeoutSeconds+30)*time.Second)
	defer cancel()
	var err error
	status := "started"
	if action == "start" {
		err = lifecycle.StartContainer(ctx, containerID)
	} else {
		if evidence, ok := lifecycle.(provider.DockerStopEvidence); ok {
			var details *model.DockerWorkload
			details, err = evidence.StopContainerWithEvidence(ctx, containerID, timeoutSeconds)
			if err == nil && details != nil {
				if _, saveErr := s.state.DockerStops(connection, func(stops map[string]store.DockerStop) {
					stops[containerID] = store.DockerStop{StartedAt: *details.StartedAt, FinishedAt: *details.FinishedAt}
				}); saveErr != nil {
					s.logger.Warn("could not record Docker stop", "error", saveErr)
				}
			}
		} else {
			err = lifecycle.StopContainer(ctx, containerID, timeoutSeconds)
		}
		status = "stopped"
	}
	if err != nil {
		writeDockerActionError(w, action+" container", err)
		return
	}
	s.invalidateDockerRuntime(connection.ID)
	writeJSON(w, http.StatusOK, map[string]string{"status": status})
}

func (s *Server) handleDockerContainerRestart(w http.ResponseWriter, r *http.Request) {
	controller, connection, ok := s.dockerController(w, r.PathValue("id"))
	if !ok {
		return
	}
	containerID := strings.ToLower(strings.TrimSpace(r.PathValue("container_id")))
	if !dockerContainerIDPattern.MatchString(containerID) {
		writeError(w, http.StatusBadRequest, "a valid Docker container ID is required")
		return
	}
	timeoutSeconds, err := dockerActionTimeout(r.URL.Query().Get("timeout_seconds"))
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	releaseMutation, ok := s.lockDockerMutation(w, connection, false)
	if !ok {
		return
	}
	defer releaseMutation()
	if !s.allowContainerMutation(w, containerID) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(timeoutSeconds+30)*time.Second)
	defer cancel()
	if err := controller.RestartContainer(ctx, containerID, timeoutSeconds); err != nil {
		writeDockerActionError(w, "restart container", err)
		return
	}
	s.invalidateDockerRuntime(connection.ID)
	writeJSON(w, http.StatusOK, map[string]string{"status": "restarted"})
}

func (s *Server) handleDockerContainerDelete(w http.ResponseWriter, r *http.Request) {
	controller, connection, ok := s.dockerController(w, r.PathValue("id"))
	if !ok {
		return
	}
	containerID := strings.ToLower(strings.TrimSpace(r.PathValue("container_id")))
	if !dockerContainerIDPattern.MatchString(containerID) {
		writeError(w, http.StatusBadRequest, "a valid Docker container ID is required")
		return
	}
	force := false
	if value := r.URL.Query().Get("force"); value != "" {
		var err error
		force, err = strconv.ParseBool(value)
		if err != nil {
			writeError(w, http.StatusBadRequest, "force must be true or false")
			return
		}
	}
	releaseMutation, ok := s.lockDockerMutation(w, connection, false)
	if !ok {
		return
	}
	defer releaseMutation()
	if !s.allowContainerMutation(w, containerID) {
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	if err := controller.DeleteContainer(ctx, containerID, force); err != nil {
		writeDockerActionError(w, "delete container", err)
		return
	}
	s.invalidateDockerRuntime(connection.ID)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleDockerComposeRestart(w http.ResponseWriter, r *http.Request) {
	controller, connection, ok := s.dockerController(w, r.PathValue("id"))
	if !ok {
		return
	}
	var request dockerComposeRestartRequest
	if !decodeJSON(w, r, 16<<10, &request) {
		return
	}
	request.Project = strings.TrimSpace(request.Project)
	if request.Project == "" {
		writeError(w, http.StatusBadRequest, "Compose project is required")
		return
	}
	if len(request.Project) > 255 {
		writeError(w, http.StatusBadRequest, "Compose project cannot be longer than 255 characters")
		return
	}
	timeoutValue := ""
	if request.TimeoutSeconds != nil {
		timeoutValue = strconv.Itoa(*request.TimeoutSeconds)
	}
	timeoutSeconds, err := dockerActionTimeout(timeoutValue)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	releaseMutation, ok := s.lockDockerMutation(w, connection, false)
	if !ok {
		return
	}
	defer releaseMutation()
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(timeoutSeconds+45)*time.Second)
	defer cancel()
	release, ok := s.lockComposeProject(w, connection.ID, request.Project)
	if !ok {
		return
	}
	defer release()
	restarted, err := controller.RestartComposeProject(ctx, request.Project, timeoutSeconds)
	if err != nil {
		writeDockerActionError(w, "restart Compose project", err)
		return
	}
	s.invalidateDockerRuntime(connection.ID)
	writeJSON(w, http.StatusOK, map[string]any{"status": "restarted", "containers": restarted})
}

func writeDockerActionError(w http.ResponseWriter, action string, err error) {
	if errors.Is(err, dockerapi.ErrDeploymentOwned) {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	writeError(w, http.StatusBadGateway, action+": "+err.Error())
}

func (s *Server) dockerController(w http.ResponseWriter, connectionID string) (provider.DockerController, model.Connection, bool) {
	connection, ok := s.state.GetConnection(connectionID)
	if !ok {
		writeError(w, http.StatusNotFound, "connection not found")
		return nil, model.Connection{}, false
	}
	if connection.Kind != model.ConnectionDocker {
		writeError(w, http.StatusBadRequest, "runtime actions are only available for Docker connections")
		return nil, model.Connection{}, false
	}
	if !connection.CanManageDocker() {
		writeError(w, http.StatusForbidden, "Docker connection is read-only")
		return nil, model.Connection{}, false
	}
	runtimeProvider, err := s.factory.ProviderFor(connection)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return nil, model.Connection{}, false
	}
	controller, ok := runtimeProvider.(provider.DockerController)
	if !ok {
		writeError(w, http.StatusNotImplemented, "Docker runtime actions are not supported by this connection")
		return nil, model.Connection{}, false
	}
	return controller, connection, true
}

func (s *Server) invalidateDockerRuntime(connectionID string) {
	s.workloads.Delete(connectionID)
	s.metrics.InvalidateSnapshot(connectionID)
}

func dockerActionTimeout(value string) (int, error) {
	if value == "" {
		return 10, nil
	}
	seconds, err := strconv.Atoi(value)
	if err != nil || seconds < 0 || seconds > 300 {
		return 0, errors.New("timeout_seconds must be between 0 and 300")
	}
	return seconds, nil
}
