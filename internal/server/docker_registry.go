package server

import (
	"context"
	"net/http"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func (s *Server) handleDockerImageCheck(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	connection, ok := s.state.GetConnection(r.PathValue("id"))
	if !ok || (connection.Mode == model.ModeAgent && !s.remoteAgentsEnabled) {
		writeError(w, http.StatusNotFound, "connection not found")
		return
	}
	if connection.Kind != model.ConnectionDocker || connection.Mode != model.ModeDirect {
		writeError(w, http.StatusBadRequest, "registry checks require a direct Docker connection")
		return
	}
	id := r.PathValue("container_id")
	if !fullDockerContainerIDPattern.MatchString(id) {
		writeError(w, http.StatusBadRequest, "a full Docker container ID is required")
		return
	}
	select {
	case s.registryChecks <- struct{}{}:
		defer func() { <-s.registryChecks }()
	default:
		w.Header().Set("Retry-After", "2")
		writeError(w, http.StatusTooManyRequests, "image checks are busy")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	runtime, err := s.factory.ProviderFor(connection)
	if err != nil {
		writeError(w, http.StatusBadGateway, "Docker connection could not be opened")
		return
	}
	if transport, closeIdle := runtime.(interface{ CloseIdleConnections() }); closeIdle {
		defer transport.CloseIdleConnections()
	}
	reader, ok := runtime.(provider.DockerRegistryImageReader)
	if !ok {
		writeError(w, http.StatusNotImplemented, "image checks are unavailable for this connection")
		return
	}
	identity, err := reader.RegistryImageIdentity(ctx, id)
	if err != nil {
		writeError(w, http.StatusBadGateway, "Docker could not verify the requested container")
		return
	}
	writeJSON(w, http.StatusOK, s.registry.Check(ctx, connection.ID, identity))
}
