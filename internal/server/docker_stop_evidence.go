package server

import (
	"context"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

// A stop record applies only to the exact run and exit observed after the action.
func annotateDockerStop(stops map[string]store.DockerStop, workload *model.Workload) {
	d := workload.Docker
	if d == nil || d.State != "exited" || d.OOMKilled || d.Dead || d.StateError || d.StartedAt == nil || d.FinishedAt == nil {
		return
	}
	stop, ok := stops[workload.UID]
	if ok && stop.StartedAt.Equal(*d.StartedAt) && stop.FinishedAt.Equal(*d.FinishedAt) {
		d.StopReason = "runwake"
	}
}

// composeStopRecorder keeps the validated Compose target operation intact while
// recording evidence only after Docker confirms the stop.
type composeStopRecorder struct {
	provider.DockerComposeController
	server     *Server
	connection model.Connection
}

func (c composeStopRecorder) ApplyComposeTarget(ctx context.Context, project, action string, target dockerapi.ComposeTarget) error {
	evidence, ok := c.DockerComposeController.(provider.DockerComposeStopEvidence)
	if !ok {
		return c.DockerComposeController.ApplyComposeTarget(ctx, project, action, target)
	}
	details, err := evidence.ApplyComposeTargetWithEvidence(ctx, project, action, target)
	if err == nil && action == "stop" && details != nil {
		if _, saveErr := c.server.state.DockerStops(c.connection, func(stops map[string]store.DockerStop) {
			stops[target.ID] = store.DockerStop{StartedAt: *details.StartedAt, FinishedAt: *details.FinishedAt}
		}); saveErr != nil {
			c.server.logger.Warn("could not record Compose stop", "error", saveErr)
		}
	}
	return err
}
