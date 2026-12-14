package server

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"path"
	"reflect"
	"regexp"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

var errAutoUpdateWindowClosed = errors.New("maintenance window closed before replacement")

const windowDeferredDetail = "The maintenance window closed before replacement. The original container was left running."

var imageIDDigest = regexp.MustCompile("^sha256:[0-9a-f]{64}$")

type imageUpdateResolver interface {
	ResolveUpdate(ctx context.Context, connection string, id imageregistry.Identity, tag, config string) (string, string, error)
}

type imageUpdateRequest struct {
	Confirmed  bool   `json:"confirmed"`
	Reference  string `json:"reference"`
	ObservedID string `json:"observed_image_id"`
	Tag        string `json:"target_tag"`
	Config     string `json:"target_image_id"`
	Source     string `json:"source"`
}

type imageUpdateResponse struct {
	Status        string `json:"status"`
	ContainerID   string `json:"container_id"`
	Reference     string `json:"reference"`
	Warning       string `json:"warning,omitempty"`
	historyDetail string
}

type updateFailure struct {
	status         int
	message        string
	historyOutcome store.ScheduledUpdateOutcome
	historyDetail  string
}

func configuredImageTag(ref string) string {
	if at := strings.LastIndexByte(ref, ':'); at > strings.LastIndexByte(ref, '/') {
		return ref[at+1:]
	}
	return "latest"
}

func (s *Server) handleDockerUpdate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	controller, conn, ok := s.dockerController(w, r.PathValue("id"))
	if !ok {
		return
	}
	if transport, canClose := controller.(interface{ CloseIdleConnections() }); canClose {
		defer transport.CloseIdleConnections()
	}
	engine, ok := controller.(provider.DockerImageUpdater)
	if !ok {
		writeError(w, http.StatusNotImplemented, "Container updates are unavailable on this connection")
		return
	}
	id := r.PathValue("container_id")
	if !fullDockerContainerIDPattern.MatchString(id) {
		writeError(w, http.StatusBadRequest, "A full Docker container ID is required")
		return
	}
	var req imageUpdateRequest
	if !decodeJSON(w, r, 4<<10, &req) {
		return
	}
	if req.Source == "" {
		req.Source = "registry"
	}
	if !req.Confirmed || req.Reference == "" || len(req.Reference) > 384 || !imageIDDigest.MatchString(req.ObservedID) || !imageIDDigest.MatchString(req.Config) || req.Tag == "" || len(req.Tag) > 128 || (req.Source != "local_tag" && req.Source != "registry") {
		writeError(w, http.StatusBadRequest, "Confirm the container, image and specific target from an update finding")
		return
	}
	release, ok := s.lockDockerMutation(w, conn, true)
	if !ok {
		return
	}
	defer release()
	if !s.allowContainerMutation(w, id) {
		return
	}
	verify, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	var item dockerapi.AutoUpdateContainer
	var inspectErr error
	if inspector, ok := engine.(provider.DockerManualUpdateInspector); ok {
		item, inspectErr = inspector.ManualUpdateIdentity(verify, id)
	} else {
		item.Identity, inspectErr = engine.RegistryImageIdentity(verify, id)
	}
	cancel()
	live := item.Identity
	if inspectErr != nil || !live.Running || live.Reference != req.Reference || live.ObservedID != req.ObservedID {
		writeError(w, http.StatusConflict, "The container or running image changed or could not be verified. Refresh the inventory.")
		return
	}
	if req.Source == "local_tag" && req.Tag != configuredImageTag(live.Reference) {
		writeError(w, http.StatusConflict, "The local tag differs from the configured image")
		return
	}
	attempt := store.ScheduledUpdateAttempt{Trigger: store.UpdateTriggerManual, ContainerID: id, WorkloadName: item.Name, ComposeProject: item.ComposeProject,
		Reference: live.Reference, PreviousDigest: live.ObservedID, PreviousDigestType: "docker_image_id", AttemptedDigest: req.Config, AttemptedDigestType: "oci_config_digest"}
	if imageIDDigest.MatchString(live.ConfigID) {
		attempt.PreviousDigest, attempt.PreviousDigestType = live.ConfigID, "oci_config_digest"
	} else if imageIDDigest.MatchString(live.ManifestID) {
		attempt.PreviousDigest, attempt.PreviousDigestType = live.ManifestID, "oci_manifest_digest"
	}
	if req.Source == "local_tag" && imageIDDigest.MatchString(live.ManifestID) {
		attempt.AttemptedDigestType = "oci_manifest_digest"
	}
	// Resolve once and retain only a registry-verified reference in history.
	var resolved *dockerapi.ImageUpdateTarget
	var verificationFailure *updateFailure
	if req.Source == "registry" {
		if resolver, ok := s.registry.(imageUpdateResolver); ok {
			select {
			case s.registryChecks <- struct{}{}:
				ctx, done := context.WithTimeout(r.Context(), 35*time.Second)
				candidate, manifest, err := resolver.ResolveUpdate(ctx, conn.ID, live, req.Tag, req.Config)
				done()
				<-s.registryChecks
				if err != nil {
					verificationFailure = &updateFailure{status: http.StatusConflict, message: "The selected registry target changed or could not be verified for this platform. Check the image again."}
				} else {
					resolved = &dockerapi.ImageUpdateTarget{CandidateReference: candidate, ConfigID: req.Config, ManifestID: manifest}
					if candidate != live.Reference {
						attempt.AttemptedReference = candidate
					}
				}
			default:
				w.Header().Set("Retry-After", "2")
				writeError(w, http.StatusTooManyRequests, "Image checks are busy")
				return
			}
		} else {
			writeError(w, http.StatusNotImplemented, "Registry update verification is unavailable")
			return
		}
	}
	attemptID, err := s.state.StartScheduledUpdateAttempt(conn, attempt)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Could not persist the update attempt. No replacement was started.")
		return
	}
	var result imageUpdateResponse
	failure := verificationFailure
	if failure == nil {
		result, failure = s.replaceDockerImage(r.Context(), conn, engine, id, req, &live, false, resolved)
	}
	if err := s.state.FinishScheduledUpdateAttempt(attemptID, updateCompletion(result, failure)); err != nil {
		s.logger.Warn("could not finish manual update history", "connection", conn.ID, "container", id, "error", err)
		if failure == nil {
			result.Warning = strings.TrimSpace(result.Warning + " The update was applied, but its history could not be saved.")
		} else {
			failure.message += " The update history could not be saved."
		}
	}
	if failure != nil {
		if failure.status == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", "2")
		}
		writeError(w, failure.status, failure.message)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

// The caller holds the endpoint mutation lock through verification, replacement and policy transfer.
func (s *Server) replaceDockerImage(ctx context.Context, conn model.Connection, engine provider.DockerImageUpdater, id string, req imageUpdateRequest, verified *imageregistry.Identity, automatic bool, resolved *dockerapi.ImageUpdateTarget) (imageUpdateResponse, *updateFailure) {
	verify, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	var live imageregistry.Identity
	var err error
	if automatic {
		live = *verified
	} else {
		live, err = engine.RegistryImageIdentity(verify, id)
	}
	if err != nil || !live.Running || live.Reference != req.Reference || live.ObservedID != req.ObservedID {
		return imageUpdateResponse{}, &updateFailure{status: http.StatusConflict, message: "The container or running image changed or could not be verified. Refresh the inventory."}
	}
	if !automatic && verified != nil && (live.ConfigID != verified.ConfigID || live.ManifestID != verified.ManifestID || !reflect.DeepEqual(live.Platform, verified.Platform)) {
		return imageUpdateResponse{}, &updateFailure{status: http.StatusConflict, message: "The container or running image changed or could not be verified. Refresh the inventory."}
	}
	target := dockerapi.ImageUpdateTarget{Reference: live.Reference, ObservedID: live.ObservedID, Platform: live.Platform, Source: req.Source, CandidateReference: live.Reference, Automatic: automatic}
	if req.Source == "registry" {
		if resolved != nil {
			target.CandidateReference, target.ConfigID, target.ManifestID = resolved.CandidateReference, resolved.ConfigID, resolved.ManifestID
		} else {
			resolver, ok := s.registry.(imageUpdateResolver)
			if !ok {
				return imageUpdateResponse{}, &updateFailure{status: http.StatusNotImplemented, message: "Registry update verification is unavailable"}
			}
			select {
			case s.registryChecks <- struct{}{}:
			default:
				return imageUpdateResponse{}, &updateFailure{status: http.StatusTooManyRequests, message: "Image checks are busy"}
			}
			candidate, manifest, resolveErr := resolver.ResolveUpdate(verify, conn.ID, live, req.Tag, req.Config)
			<-s.registryChecks
			if resolveErr != nil || (automatic && (candidate != live.Reference || !imageIDDigest.MatchString(manifest))) {
				return imageUpdateResponse{}, &updateFailure{status: http.StatusConflict, message: "The selected registry target changed or could not be verified for this platform. Check the image again."}
			}
			target.CandidateReference = candidate
			target.ConfigID = req.Config
			target.ManifestID = manifest
		}
	} else {
		if automatic || req.Tag != configuredImageTag(live.Reference) {
			return imageUpdateResponse{}, &updateFailure{status: http.StatusConflict, message: "The local tag differs from the configured image"}
		}
		if live.ManifestID != "" {
			target.ManifestID = req.Config
		} else {
			target.ConfigID = req.Config
		}
	}
	current, exists := s.state.GetConnection(conn.ID)
	if !exists || !directDocker(current) || !current.CanManageDocker() || !current.UpdatedAt.Equal(conn.UpdatedAt) || dockerTargetFingerprint(current) != dockerTargetFingerprint(conn) {
		return imageUpdateResponse{}, &updateFailure{status: http.StatusConflict, message: "The Docker connection changed. Refresh the inventory."}
	}
	if automatic {
		enrolled, readErr := s.isAutoUpdateEnrolled(conn, id, live.Reference)
		if readErr != nil || !enrolled {
			return imageUpdateResponse{}, &updateFailure{status: http.StatusConflict, message: "Container enrollment could not be verified."}
		}
		target.BeforeStop = func() error {
			if ctx.Err() != nil {
				return errors.New("automatic update canceled before replacement")
			}
			policy, windowErr := s.state.AutoUpdateWindow(conn)
			if windowErr != nil {
				return errors.New("could not verify the automatic update window")
			}
			if policy != nil && !policy.Allows(s.updateNow()) {
				return errAutoUpdateWindowClosed
			}
			return nil
		}
		if gateErr := target.BeforeStop(); gateErr != nil {
			failure := &updateFailure{status: http.StatusConflict, message: gateErr.Error()}
			if errors.Is(gateErr, errAutoUpdateWindowClosed) {
				failure.historyDetail = windowDeferredDetail
				failure.historyOutcome = store.ScheduledUpdateDeferred
			}
			return imageUpdateResponse{}, failure
		}
		if saveErr := s.recordAutoUpdate(conn, id, live.Reference, "updating", "Applying verified build of the configured tag."); saveErr != nil {
			return imageUpdateResponse{}, &updateFailure{status: http.StatusInternalServerError, message: "Could not persist the automatic update attempt."}
		}
	}
	if ctx.Err() != nil {
		return imageUpdateResponse{}, &updateFailure{status: http.StatusConflict, message: "The update was canceled before replacement."}
	}
	// Finish the requested transaction and its recovery if the browser disconnects or scheduling stops.
	apply, end := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Minute)
	defer end()
	replacement, err := engine.UpdateContainerImage(apply, id, target)
	for _, alias := range s.state.ListConnections() {
		if directDocker(alias) && mutationEndpoint(alias) == mutationEndpoint(conn) {
			s.invalidateDockerRuntime(alias.ID)
		}
	}
	if replacement == "" {
		if err == nil {
			return imageUpdateResponse{}, &updateFailure{status: http.StatusBadGateway, message: "Docker did not return a replacement container."}
		}
		status := http.StatusBadGateway
		if errors.Is(err, dockerapi.ErrImageUpdateStale) {
			status = http.StatusConflict
		}
		failure := &updateFailure{status: status, message: err.Error(), historyDetail: "Docker could not apply the candidate image."}
		var recovery *dockerapi.ImageUpdateRecoveryError
		if errors.As(err, &recovery) {
			if recovery.Restored {
				failure.historyOutcome = store.ScheduledUpdateRolledBack
				failure.historyDetail = "Docker restored the original running container after replacement failed."
			} else {
				failure.historyOutcome = store.ScheduledUpdateIncomplete
				failure.historyDetail = "Docker could not confirm recovery. Inspect the original and staging containers."
			}
		} else if errors.Is(err, errAutoUpdateWindowClosed) {
			failure.historyDetail = windowDeferredDetail
			failure.historyOutcome = store.ScheduledUpdateDeferred
		} else if errors.Is(err, dockerapi.ErrImageUpdateStale) {
			failure.historyDetail = "The container or candidate image changed during staging."
		}
		return imageUpdateResponse{}, failure
	}
	result := imageUpdateResponse{Status: "updated", ContainerID: replacement, Reference: target.CandidateReference}
	if err != nil {
		result.Warning = err.Error()
		result.historyDetail = "The replacement is running. Docker could not remove the original container."
	}
	dropped, policyErr := s.rekeyAutoUpdate(conn, id, replacement, live.Reference, target.CandidateReference)
	if policyErr != nil {
		const transferWarning = "Could not transfer automatic update enrollment. Check the replacement's enrollment."
		result.Warning = strings.TrimSpace(result.Warning + " " + transferWarning)
		result.historyDetail = strings.TrimSpace(result.historyDetail + " " + transferWarning)
		s.logger.Warn("could not transfer automatic update enrollment", "connection", conn.ID, "container", id, "replacement", replacement, "error", policyErr)
		// An untransferred policy references only the retired full ID. Leave a
		// visible outcome there if the store can still accept writes.
		if automatic {
			_ = s.recordAutoUpdate(conn, id, live.Reference, "failed", result.Warning)
		}
	} else if dropped {
		result.Warning = strings.TrimSpace(result.Warning + " Automatic updates were disabled because the configured tag changed.")
	}
	return result, nil
}

type dockerMutationEndpoint struct {
	endpoint string
	sshHost  string
	sshPort  int
}

// Credentials can differ across saved connections that control the same Docker endpoint.
func mutationEndpoint(c model.Connection) dockerMutationEndpoint {
	key := dockerMutationEndpoint{endpoint: "unix:///var/run/docker.sock"}
	if c.Docker != nil && c.Docker.Endpoint != "" {
		raw := strings.TrimSpace(c.Docker.Endpoint)
		key.endpoint = raw
		if strings.HasPrefix(raw, "/") {
			key.endpoint = "unix://" + path.Clean(raw)
		} else if u, err := url.Parse(raw); err == nil {
			switch u.Scheme {
			case "unix":
				key.endpoint = "unix://" + path.Clean(u.Path)
			case "tcp", "tls", "http", "https":
				key.endpoint = strings.ToLower(u.Host)
			}
		}
	}
	if c.SSH != nil {
		key.sshHost = strings.ToLower(c.SSH.Host)
		key.sshPort = c.SSH.Port
		if key.sshPort == 0 {
			key.sshPort = 22
		}
	}
	return key
}

// An image replacement conflicts with mutations to any container in a Compose
// operation. Existing non-replacement actions retain their project concurrency.
func (s *Server) lockDockerMutation(w http.ResponseWriter, connection model.Connection, exclusive bool) (func(), bool) {
	release, ok := s.tryDockerMutation(connection, exclusive)
	if !ok {
		writeError(w, http.StatusLocked, "A Docker operation is running on this connection")
	}
	return release, ok
}

func (s *Server) tryDockerMutation(connection model.Connection, exclusive bool) (func(), bool) {
	s.mutationMu.Lock()
	defer s.mutationMu.Unlock()
	key := mutationEndpoint(connection)
	active := s.mutations[key]
	if active < 0 || (exclusive && active > 0) {
		return nil, false
	}
	if s.mutations == nil {
		s.mutations = make(map[dockerMutationEndpoint]int)
	}
	if exclusive {
		s.mutations[key] = -1
	} else {
		s.mutations[key]++
	}
	return func() {
		s.mutationMu.Lock()
		defer s.mutationMu.Unlock()
		if s.mutations[key] <= 1 {
			delete(s.mutations, key)
		} else {
			s.mutations[key]--
		}
	}, true
}
