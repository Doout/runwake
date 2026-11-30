package server

import (
	"context"
	"sort"
	"time"

	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func (s *Server) applyScheduledImageUpdates(ctx context.Context, c model.Connection, results map[string]imageregistry.Result) {
	if ctx.Err() != nil || !directDocker(c) || !c.CanManageDocker() || len(results) == 0 {
		return
	}
	policies, err := s.autoUpdateEnrollments(c)
	if err != nil {
		s.logger.Warn("could not read automatic update enrollment", "connection", c.ID, "error", err)
		return
	}
	var ids []string
	for id, policy := range policies {
		result := results[id]
		if result.Source == "registry" && result.Status == "update_available" && result.Reference == policy.Reference &&
			fullDockerContainerIDPattern.MatchString(id) && imageIDDigest.MatchString(result.ObservedID) && imageIDDigest.MatchString(result.RegistryID) {
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 {
		return
	}
	runtime, err := s.factory.ProviderFor(c)
	if err != nil {
		s.logger.Warn("could not open Docker for automatic updates", "connection", c.ID, "error", err)
		return
	}
	if transport, ok := runtime.(interface{ CloseIdleConnections() }); ok {
		defer transport.CloseIdleConnections()
	}
	engine, ok := runtime.(provider.DockerImageUpdater)
	if !ok {
		return
	}

	// The scheduler already bounds concurrent connection workers. Serialize
	// enrolled replacements here, and limit starting new work in a single pass.
	window, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	sort.Slice(ids, func(i, j int) bool {
		a, b := policies[ids[i]].LastAttemptAt, policies[ids[j]].LastAttemptAt
		switch {
		case a == nil && b != nil:
			return true
		case b == nil && a != nil:
			return false
		case a != nil && b != nil && !a.Equal(*b):
			return a.Before(*b)
		default:
			return ids[i] < ids[j]
		}
	})
	for _, id := range ids {
		if window.Err() != nil {
			return
		}
		release, acquired := s.tryDockerMutation(c, true)
		if !acquired {
			// A policy edit or another operation owns this endpoint.
			continue
		}
		finding := results[id]
		req := imageUpdateRequest{Reference: finding.Reference, ObservedID: finding.ObservedID, Tag: configuredImageTag(finding.Reference), Config: finding.RegistryID, Source: "registry"}
		response, failure := s.replaceDockerImage(window, c, engine, id, req, true)
		status, detail, currentID := "updated", "Applied verified build of the configured tag.", response.ContainerID
		if failure != nil {
			status, detail, currentID = "failed", failure.message, id
		} else if response.Warning != "" {
			detail = response.Warning
		}
		if err := s.recordAutoUpdate(c, currentID, finding.Reference, status, detail); err != nil {
			s.logger.Warn("could not record automatic update", "connection", c.ID, "container", currentID, "error", err)
			release()
			return
		}
		s.logger.Info("automatic container update", "connection", c.ID, "container", id, "replacement", response.ContainerID, "status", status, "detail", detail)
		release()
	}
}
