package server

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/provider"
)

func (s *Server) handleComposeOperation(w http.ResponseWriter, r *http.Request) {
	controller, connection, ok := s.dockerController(w, r.PathValue("id"))
	if !ok {
		return
	}
	compose, ok := controller.(provider.DockerComposeController)
	if !ok {
		writeError(w, http.StatusNotImplemented, "Compose operations are unavailable on this connection")
		return
	}
	var req struct {
		Project  string `json:"project"`
		Service  string `json:"service"`
		Action   string `json:"action"`
		Revision string `json:"revision"`
	}
	if !decodeJSON(w, r, 16<<10, &req) {
		return
	}
	if strings.TrimSpace(req.Project) == "" || len(req.Project) > 255 || len(req.Service) > 255 || !slices.Contains([]string{"start", "stop", "restart"}, req.Action) {
		writeError(w, http.StatusBadRequest, "A Compose project and a start, stop, or restart action are required")
		return
	}
	apply := strings.HasSuffix(r.URL.Path, "/apply")
	if apply {
		if req.Revision == "" {
			writeError(w, http.StatusBadRequest, "Preview this operation before applying it")
			return
		}
		releaseMutation, ok := s.lockDockerMutation(w, connection, false)
		if !ok {
			return
		}
		defer releaseMutation()
		release, ok := s.lockComposeProject(w, connection.ID, req.Project)
		if !ok {
			return
		}
		defer release()
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	plan, err := compose.ComposePlan(ctx, req.Project, req.Service, req.Action)
	cancel()
	if errors.Is(err, dockerapi.ErrDeploymentOwned) {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if errors.Is(err, dockerapi.ErrComposeScopeLimit) {
		writeError(w, http.StatusUnprocessableEntity, err.Error())
		return
	}
	if err != nil {
		writeError(w, http.StatusBadGateway, "Docker could not list the Compose containers")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if apply && req.Revision != plan.Revision {
		writeError(w, http.StatusConflict, "Compose targets or states changed. Preview the operation again.")
		return
	}
	if len(plan.Targets) == 0 {
		writeError(w, http.StatusNotFound, "No existing Compose containers match this scope")
		return
	}
	if apply {
		ids := make([]string, 0, len(plan.Targets))
		for _, target := range plan.Targets {
			ids = append(ids, target.ID)
		}
		if !s.allowContainerMutation(w, ids...) {
			return
		}
		applyCtx, end := context.WithTimeout(r.Context(), 3*time.Minute)
		defer end()
		runComposeOperation(applyCtx, composeStopRecorder{DockerComposeController: compose, server: s, connection: connection}, &plan, func() bool {
			current, found := s.state.GetConnection(connection.ID)
			return found && current.CanManageDocker()
		})
		s.invalidateDockerRuntime(connection.ID)
	}
	writeJSON(w, http.StatusOK, plan)
}

func runComposeOperation(ctx context.Context, controller provider.DockerComposeController, plan *dockerapi.ComposePlan, canManage func() bool) {
	failedServices := map[string]bool{}
	completed := 0
	for i := range plan.Targets {
		target := &plan.Targets[i]
		switch target.Status {
		case "skipped":
			continue
		case "blocked":
			failedServices[target.Service] = true
			continue
		}
		if slices.ContainsFunc(target.After, func(name string) bool { return failedServices[name] }) {
			target.Status = "blocked"
			target.Detail = "A prerequisite service did not complete"
			failedServices[target.Service] = true
			continue
		}
		if ctx.Err() != nil || !canManage() {
			target.Status = "blocked"
			target.Detail = "Operation interrupted or manage access revoked"
			failedServices[target.Service] = true
			continue
		}
		callCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
		err := controller.ApplyComposeTarget(callCtx, plan.Project, plan.Action, *target)
		cancel()
		if err != nil {
			target.Status = "failed"
			target.Detail = err.Error()
			failedServices[target.Service] = true
			continue
		}
		target.Status = "completed"
		completed++
	}
	plan.Status = "completed"
	if len(failedServices) > 0 {
		plan.Status = "blocked"
		if completed > 0 {
			plan.Status = "partial"
		}
	}
}

func (s *Server) lockComposeProject(w http.ResponseWriter, connection, project string) (func(), bool) {
	key := [2]string{connection, project}
	if _, busy := s.composeOperations.LoadOrStore(key, true); busy {
		writeError(w, http.StatusConflict, "An operation is running for this project")
		return nil, false
	}
	return func() { s.composeOperations.Delete(key) }, true
}
