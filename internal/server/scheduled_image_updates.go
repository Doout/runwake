package server

import (
	"context"
	"errors"
	"sort"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

// On a window opening, firstRelease reserves the first replacement before its
// occurrence is persisted. Other replacements take the usual per-container lock.
func (s *Server) applyScheduledImageUpdates(ctx context.Context, c model.Connection, results map[string]imageregistry.Result, firstRelease func()) {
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
		release := firstRelease
		firstRelease = nil
		if release == nil {
			var acquired bool
			release, acquired = s.tryDockerMutation(c, true)
			if !acquired {
				// A policy edit or another operation owns this endpoint.
				continue
			}
		}
		err := s.applyScheduledImageUpdate(window, c, engine, id, results[id])
		release()
		if errors.Is(err, store.ErrScheduledUpdatePending) {
			continue
		}
		if err != nil {
			s.logger.Warn("could not persist scheduled update", "connection", c.ID, "container", id, "error", err)
			return
		}
	}
}

// Called with the endpoint mutation lock held through enrollment and history writes.
func (s *Server) applyScheduledImageUpdate(ctx context.Context, c model.Connection, engine provider.DockerImageUpdater, id string, finding imageregistry.Result) error {
	if err := s.checkUnmanagedContainers([]string{id}); err != nil {
		if errors.Is(err, dockerapi.ErrDeploymentOwned) {
			return nil
		}
		return err
	}
	window, err := s.state.AutoUpdateWindow(c)
	if err != nil {
		return err
	}
	if window != nil && !window.Allows(s.updateNow()) {
		return nil
	}
	enrollments, err := s.autoUpdateEnrollments(c)
	if err != nil {
		return err
	}
	policy, enrolled := enrollments[id]
	if !enrolled || policy.Reference != finding.Reference {
		return nil
	}
	attempt := store.ScheduledUpdateAttempt{
		ContainerID: id, WorkloadName: policy.Name, ComposeProject: policy.ComposeProject,
		Reference: finding.Reference, PreviousDigest: finding.ObservedID, PreviousDigestType: "docker_image_id",
		AttemptedDigest: finding.RegistryID, AttemptedDigestType: "oci_config_digest",
	}
	if imageIDDigest.MatchString(finding.RunningID) {
		attempt.PreviousDigest, attempt.PreviousDigestType = finding.RunningID, "oci_config_digest"
	}
	verify, cancel := context.WithTimeout(ctx, 35*time.Second)
	item, inspectErr := inspectScheduledUpdate(verify, engine, id, policy.ComposeProject)
	cancel()
	if inspectErr == nil {
		attempt.WorkloadName, attempt.ComposeProject = item.Name, item.ComposeProject
	}
	attemptID, err := s.state.StartScheduledUpdateAttempt(c, attempt)
	if err != nil {
		return err
	}
	var response imageUpdateResponse
	var failure *updateFailure
	if inspectErr != nil {
		failure = &updateFailure{message: inspectErr.Error(), historyDetail: "Could not verify automatic update eligibility."}
	} else {
		req := imageUpdateRequest{Reference: finding.Reference, ObservedID: finding.ObservedID, Tag: configuredImageTag(finding.Reference), Config: finding.RegistryID, Source: "registry"}
		response, failure = s.replaceDockerImage(ctx, c, engine, id, req, &item.Identity, true, nil)
	}
	completion := updateCompletion(response, failure)
	currentID := response.ContainerID
	if failure != nil {
		currentID = id
	}
	finishErr := s.state.FinishScheduledUpdateAttempt(attemptID, completion)
	policyStatus := "updated"
	if failure != nil {
		policyStatus = "failed"
		if completion.Outcome == store.ScheduledUpdateDeferred {
			policyStatus = "deferred"
		}
	}
	policyErr := s.recordAutoUpdate(c, currentID, finding.Reference, policyStatus, completion.Detail)
	s.logger.Info("automatic container update", "connection", c.ID, "container", id, "replacement", response.ContainerID, "status", completion.Outcome, "detail", completion.Detail)
	return errors.Join(finishErr, policyErr)
}

func updateCompletion(response imageUpdateResponse, failure *updateFailure) store.ScheduledUpdateCompletion {
	completion := store.ScheduledUpdateCompletion{Outcome: store.ScheduledUpdateUpdated, Detail: "Applied the verified image.", ReplacementContainerID: response.ContainerID}
	if failure != nil {
		completion.Outcome, completion.Detail = store.ScheduledUpdateFailed, failure.message
		if failure.historyOutcome != "" {
			completion.Outcome = failure.historyOutcome
		}
		if failure.historyDetail != "" {
			completion.Detail = failure.historyDetail
		}
	} else if response.historyDetail != "" {
		completion.Detail = response.historyDetail
	}
	return completion
}

func inspectScheduledUpdate(ctx context.Context, engine provider.DockerImageUpdater, id, enrolledProject string) (dockerapi.AutoUpdateContainer, error) {
	if inspector, ok := engine.(provider.DockerAutoUpdateBatchInspector); ok {
		items, err := inspector.AutoUpdateIdentities(ctx, []string{id})
		if err != nil {
			return dockerapi.AutoUpdateContainer{}, err
		}
		item, ok := items[id]
		if !ok {
			return item, errors.New("could not verify the selected Docker container")
		}
		return item, nil
	}
	if inspector, ok := engine.(provider.DockerAutoUpdateInspector); ok {
		identity, name, err := inspector.AutoUpdateIdentity(ctx, id)
		return dockerapi.AutoUpdateContainer{Identity: identity, Name: name, ComposeProject: enrolledProject}, err
	}
	return dockerapi.AutoUpdateContainer{}, errors.New("automatic update eligibility is unavailable")
}
