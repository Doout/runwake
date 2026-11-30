package server

import (
	"context"
	"net/http"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func (s *Server) handleDockerResources(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	connection, ok := s.state.GetConnection(r.PathValue("id"))
	if !ok || (connection.Mode == model.ModeAgent && !s.remoteAgentsEnabled) {
		writeError(w, http.StatusNotFound, "connection not found")
		return
	}
	if connection.Kind != model.ConnectionDocker || connection.Mode != model.ModeDirect {
		writeError(w, http.StatusBadRequest, "Resources require a direct Docker connection")
		return
	}
	runtimeProvider, err := s.factory.ProviderFor(connection)
	if err != nil {
		writeError(w, http.StatusBadGateway, "Docker connection could not be opened")
		return
	}
	reader, ok := runtimeProvider.(provider.DockerResourceReader)
	if !ok {
		writeError(w, http.StatusNotImplemented, "Resources are unavailable for this Docker connection")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	inventory, err := reader.ResourceInventory(ctx)
	if err != nil {
		writeError(w, http.StatusBadGateway, "Docker resource inventory could not be read. Check the Docker connection and try again.")
		return
	}
	writeJSON(w, http.StatusOK, inventory)
}
