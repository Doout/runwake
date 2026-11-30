package server

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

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
	Status      string `json:"status"`
	ContainerID string `json:"container_id"`
	Reference   string `json:"reference"`
	Warning     string `json:"warning,omitempty"`
}

type updateFailure struct {
	status  int
	message string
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
	result, failure := s.replaceDockerImage(r.Context(), conn, engine, id, req, false)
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
func (s *Server) replaceDockerImage(ctx context.Context, conn model.Connection, engine provider.DockerImageUpdater, id string, req imageUpdateRequest, automatic bool) (imageUpdateResponse, *updateFailure) {
	verify, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	var live imageregistry.Identity
	var err error
	if automatic {
		inspector, ok := engine.(provider.DockerAutoUpdateInspector)
		if !ok {
			return imageUpdateResponse{}, &updateFailure{http.StatusNotImplemented, "Automatic update eligibility is unavailable"}
		}
		live, _, err = inspector.AutoUpdateIdentity(verify, id)
		if err != nil {
			return imageUpdateResponse{}, &updateFailure{http.StatusConflict, err.Error()}
		}
	} else {
		live, err = engine.RegistryImageIdentity(verify, id)
	}
	if err != nil || !live.Running || live.Reference != req.Reference || live.ObservedID != req.ObservedID {
		return imageUpdateResponse{}, &updateFailure{http.StatusConflict, "The container or running image changed or could not be verified. Refresh the inventory."}
	}
	target := dockerapi.ImageUpdateTarget{Reference: live.Reference, ObservedID: live.ObservedID, Platform: live.Platform, Source: req.Source, CandidateReference: live.Reference, Automatic: automatic}
	if req.Source == "registry" {
		resolver, ok := s.registry.(imageUpdateResolver)
		if !ok {
			return imageUpdateResponse{}, &updateFailure{http.StatusNotImplemented, "Registry update verification is unavailable"}
		}
		select {
		case s.registryChecks <- struct{}{}:
		default:
			return imageUpdateResponse{}, &updateFailure{http.StatusTooManyRequests, "Image checks are busy"}
		}
		candidate, manifest, resolveErr := resolver.ResolveUpdate(verify, conn.ID, live, req.Tag, req.Config)
		<-s.registryChecks
		if resolveErr != nil || (automatic && (candidate != live.Reference || !imageIDDigest.MatchString(manifest))) {
			return imageUpdateResponse{}, &updateFailure{http.StatusConflict, "The selected registry target changed or could not be verified for this platform. Check the image again."}
		}
		target.CandidateReference = candidate
		target.ConfigID = req.Config
		target.ManifestID = manifest
	} else {
		if automatic || req.Tag != configuredImageTag(live.Reference) {
			return imageUpdateResponse{}, &updateFailure{http.StatusConflict, "The local tag differs from the configured image"}
		}
		if live.ManifestID != "" {
			target.ManifestID = req.Config
		} else {
			target.ConfigID = req.Config
		}
	}
	current, exists := s.state.GetConnection(conn.ID)
	if !exists || !directDocker(current) || !current.CanManageDocker() || !current.UpdatedAt.Equal(conn.UpdatedAt) || dockerTargetFingerprint(current) != dockerTargetFingerprint(conn) {
		return imageUpdateResponse{}, &updateFailure{http.StatusConflict, "The Docker connection changed. Refresh the inventory."}
	}
	if automatic {
		enrolled, readErr := s.isAutoUpdateEnrolled(conn, id, live.Reference)
		if readErr != nil || !enrolled {
			return imageUpdateResponse{}, &updateFailure{http.StatusConflict, "Container enrollment could not be verified."}
		}
		if saveErr := s.recordAutoUpdate(conn, id, live.Reference, "updating", "Applying verified build of the configured tag."); saveErr != nil {
			return imageUpdateResponse{}, &updateFailure{http.StatusInternalServerError, "Could not persist the automatic update attempt."}
		}
	}
	if ctx.Err() != nil {
		return imageUpdateResponse{}, &updateFailure{http.StatusConflict, "The update was canceled before replacement."}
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
			return imageUpdateResponse{}, &updateFailure{http.StatusBadGateway, "Docker did not return a replacement container."}
		}
		status := http.StatusBadGateway
		if errors.Is(err, dockerapi.ErrImageUpdateStale) {
			status = http.StatusConflict
		}
		return imageUpdateResponse{}, &updateFailure{status, err.Error()}
	}
	result := imageUpdateResponse{Status: "updated", ContainerID: replacement, Reference: target.CandidateReference}
	if err != nil {
		result.Warning = err.Error()
	}
	dropped, policyErr := s.rekeyAutoUpdate(conn, id, replacement, live.Reference, target.CandidateReference)
	if policyErr != nil {
		result.Warning = strings.TrimSpace(result.Warning + " Could not transfer automatic update enrollment. Check the replacement's enrollment.")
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
