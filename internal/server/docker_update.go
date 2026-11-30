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
	var req struct {
		Confirmed  bool   `json:"confirmed"`
		Reference  string `json:"reference"`
		ObservedID string `json:"observed_image_id"`
		Tag        string `json:"target_tag"`
		Config     string `json:"target_image_id"`
		Source     string `json:"source"`
	}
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
	verify, cancel := context.WithTimeout(r.Context(), 35*time.Second)
	defer cancel()
	live, err := engine.RegistryImageIdentity(verify, id)
	if err != nil || !live.Running || live.Reference != req.Reference || live.ObservedID != req.ObservedID {
		writeError(w, http.StatusConflict, "The container or running image changed or could not be verified. Refresh the inventory.")
		return
	}
	target := dockerapi.ImageUpdateTarget{Reference: live.Reference, ObservedID: live.ObservedID, Platform: live.Platform, Source: req.Source, CandidateReference: live.Reference}
	if req.Source == "registry" {
		resolver, ok := s.registry.(imageUpdateResolver)
		if !ok {
			writeError(w, http.StatusNotImplemented, "Registry update verification is unavailable")
			return
		}
		select {
		case s.registryChecks <- struct{}{}:
		default:
			w.Header().Set("Retry-After", "2")
			writeError(w, http.StatusTooManyRequests, "Image checks are busy")
			return
		}
		candidate, manifest, resolveErr := resolver.ResolveUpdate(verify, conn.ID, live, req.Tag, req.Config)
		<-s.registryChecks
		if resolveErr != nil {
			writeError(w, http.StatusConflict, "The selected registry target changed or could not be verified for this platform. Check the image again.")
			return
		}
		target.CandidateReference = candidate
		target.ConfigID = req.Config
		target.ManifestID = manifest
	} else {
		tag := "latest"
		if at := strings.LastIndexByte(live.Reference, ':'); at > strings.LastIndexByte(live.Reference, '/') {
			tag = live.Reference[at+1:]
		}
		if req.Tag != tag {
			writeError(w, http.StatusConflict, "The local tag differs from the configured image")
			return
		}
		if live.ManifestID != "" {
			target.ManifestID = req.Config
		} else {
			target.ConfigID = req.Config
		}
	}
	current, exists := s.state.GetConnection(conn.ID)
	if !exists || !current.CanManageDocker() || !current.UpdatedAt.Equal(conn.UpdatedAt) || dockerTargetFingerprint(current) != dockerTargetFingerprint(conn) {
		writeError(w, http.StatusConflict, "The Docker connection changed. Refresh the inventory.")
		return
	}
	if r.Context().Err() != nil {
		return
	}
	// Finish the requested transaction and its recovery if the browser disconnects.
	apply, end := context.WithTimeout(context.WithoutCancel(r.Context()), 10*time.Minute)
	defer end()
	replacement, err := engine.UpdateContainerImage(apply, id, target)
	for _, alias := range s.state.ListConnections() {
		if directDocker(alias) && mutationEndpoint(alias) == mutationEndpoint(conn) {
			s.invalidateDockerRuntime(alias.ID)
		}
	}
	if err != nil && replacement == "" {
		status := http.StatusBadGateway
		if errors.Is(err, dockerapi.ErrImageUpdateStale) {
			status = http.StatusConflict
		}
		writeError(w, status, err.Error())
		return
	}
	result := map[string]string{"status": "updated", "container_id": replacement, "reference": target.CandidateReference}
	if err != nil {
		result["warning"] = err.Error()
	}
	writeJSON(w, http.StatusOK, result)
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
	s.mutationMu.Lock()
	defer s.mutationMu.Unlock()
	key := mutationEndpoint(connection)
	active := s.mutations[key]
	if active < 0 || (exclusive && active > 0) {
		writeError(w, http.StatusLocked, "A Docker operation is running on this connection")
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
