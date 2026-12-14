package dockerapi

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Doout/runwake/internal/imageregistry"
)

// ImageUpdateTarget is server-verified evidence for exactly one confirmation.
type ImageUpdateTarget struct {
	Reference, ObservedID, CandidateReference, ConfigID, ManifestID, Source string
	Platform                                                                imageregistry.Platform
	Automatic                                                               bool
	// BeforeStop rechecks automatic scheduling after staging, before disrupting the original.
	BeforeStop func() error `json:"-"`
}

type fields map[string]json.RawMessage

func readField[T any](f fields, key string) T {
	var v T
	_ = json.Unmarshal(f[key], &v)
	return v
}
func putField(f fields, key string, value any) {
	f[key], _ = json.Marshal(value)
}

type updateInspect struct {
	ContainerInspect
	Config, HostConfig fields
	NetworkSettings    struct {
		Ports map[string][]struct {
			HostIP   string `json:"HostIp"`
			HostPort string
		}
		Networks map[string]fields
	}
}

// Keep the typed discovery fields and the full create-compatible configuration.
func (c *Client) updateInspect(ctx context.Context, id string) (v updateInspect, err error) {
	var raw json.RawMessage
	if err = c.getJSON(ctx, true, "/containers/"+id+"/json", nil, &raw); err != nil {
		return
	}
	if err = json.Unmarshal(raw, &v); err != nil {
		return
	}
	err = json.Unmarshal(raw, &v.ContainerInspect)
	if err == nil && (v.ID != id || v.Config == nil || v.HostConfig == nil) {
		err = errors.New("incomplete Docker container configuration")
	}
	return
}

var cgroupContainerID = regexp.MustCompile(`(?:/docker/|docker-|cri-containerd-|crio-)([0-9a-f]{64})(?:/|\.scope|$)`)
var hostnameFileRoot = regexp.MustCompile(`/containers/([0-9a-f]{64})/(hostname|hosts|resolv\.conf)$`)

// A host-installed server can see every container beneath /var/lib/docker.
// Only consider cgroups of this process or Docker's own /etc mounts.
func processContainerID(cgroup, mountinfo string) string {
	for _, line := range strings.Split(cgroup, "\n") {
		if match := cgroupContainerID.FindStringSubmatch(line); match != nil {
			return match[1]
		}
	}
	id := ""
	for _, line := range strings.Split(mountinfo, "\n") {
		parts := strings.Fields(line)
		if len(parts) < 5 {
			continue
		}
		match := hostnameFileRoot.FindStringSubmatch(parts[3])
		if match == nil || parts[4] != "/etc/"+match[2] {
			continue
		}
		if id != "" && id != match[1] {
			return ""
		}
		id = match[1]
	}
	return id
}

type serverContainerIdentity struct {
	id, hostname  string
	containerized bool
}

func localServerIdentity() serverContainerIdentity {
	hostname, _ := os.Hostname()
	cgroup, _ := os.ReadFile("/proc/self/cgroup")
	mountinfo, _ := os.ReadFile("/proc/self/mountinfo")
	_, docker := os.Stat("/.dockerenv")
	_, podman := os.Stat("/run/.containerenv")
	return serverContainerIdentity{id: processContainerID(string(cgroup), string(mountinfo)), hostname: hostname,
		containerized: docker == nil || podman == nil || os.Getenv("KUBERNETES_SERVICE_HOST") != ""}
}

func supportedUpdate(v updateInspect, server serverContainerIdentity) error {
	if !v.State.Running || v.State.Status != "running" || v.State.Paused || v.State.Restarting {
		return errors.New("image updates require a running container")
	}
	if server.id == v.ID || (server.id == "" && server.hostname != "" && (v.ContainerInspect.Config.Hostname == server.hostname || v.ID[:12] == server.hostname)) {
		return errors.New("update the Runwake server through its deployment")
	}
	if server.id == "" && server.containerized {
		return errors.New("cannot verify the Runwake server container identity; apply this update through the deployment")
	}
	if readField[bool](v.HostConfig, "AutoRemove") {
		return errors.New("auto-remove containers cannot retain a rollback copy")
	}
	if timeout := readField[*int](v.Config, "StopTimeout"); timeout != nil && *timeout < 0 {
		return errors.New("update containers with an unlimited stop timeout through their deployment")
	}
	labels := v.ContainerInspect.Config.Labels
	if DeploymentOwned(labels) || labels["com.docker.swarm.service.id"] != "" || labels["io.kubernetes.pod.uid"] != "" {
		return errors.New("update this orchestrator-managed container through its deployment")
	}
	for _, key := range []string{"NetworkMode", "PidMode", "IpcMode"} {
		if strings.HasPrefix(readField[string](v.HostConfig, key), "container:") {
			return errors.New("update containers sharing namespaces through their deployment")
		}
	}
	if len(readField[[]string](v.HostConfig, "VolumesFrom")) > 0 || len(readField[[]string](v.HostConfig, "Links")) > 0 {
		return errors.New("update linked containers or containers using volumes-from through their deployment")
	}
	return nil
}

func referencesContainer(ref, name, id string) bool {
	ref = strings.TrimPrefix(ref, "/")
	return ref == name || len(ref) >= 12 && strings.HasPrefix(id, ref)
}

func (c *Client) checkDependents(ctx context.Context, v updateInspect, automatic bool) error {
	items, err := c.ListContainers(ctx)
	if err != nil {
		return err
	}
	if automatic {
		if err := checkWatchtowerOwnership(v, hasExternalWatchtower(items)); err != nil {
			return err
		}
	}
	name := strings.TrimPrefix(v.Name, "/")
	for _, item := range items {
		if item.ID == v.ID {
			continue
		}
		var other struct{ HostConfig fields }
		if !fullContainerID(item.ID) {
			return errors.New("cannot verify dependency inventory")
		}
		if err := c.getJSON(ctx, true, "/containers/"+item.ID+"/json", nil, &other); err != nil {
			return err
		}
		if other.HostConfig == nil {
			return errors.New("cannot verify dependent container settings")
		}
		for _, key := range []string{"NetworkMode", "PidMode", "IpcMode"} {
			if ref, ok := strings.CutPrefix(readField[string](other.HostConfig, key), "container:"); ok && referencesContainer(ref, name, v.ID) {
				return fmt.Errorf("container %.12s shares this container's %s; update them through their deployment", item.ID, key)
			}
		}
		for _, key := range []string{"Links", "VolumesFrom"} {
			for _, ref := range readField[[]string](other.HostConfig, key) {
				ref, _, _ = strings.Cut(ref, ":")
				if referencesContainer(ref, name, v.ID) {
					return fmt.Errorf("container %.12s depends on this container through %s", item.ID, key)
				}
			}
		}
	}
	return nil
}

func fullContainerID(id string) bool { return isImageDigest("sha256:" + id) }

func replacementConfig(v updateInspect, ref string) (fields, error) {
	cfg, host := maps.Clone(v.Config), maps.Clone(v.HostConfig)
	putField(cfg, "Image", ref)
	if readField[string](cfg, "Hostname") == v.ID[:12] {
		delete(cfg, "Hostname")
	}

	// Explicit mounts retain their options. Bind image-declared anonymous
	// volumes to the actual Docker volume used by the running container.
	mounts := readField[[]fields](host, "Mounts")
	binds := readField[[]string](host, "Binds")
	for _, m := range v.Mounts {
		if m.Type != "volume" {
			continue
		}
		if m.Name == "" || m.Destination == "" {
			return nil, errors.New("volume identity is unavailable")
		}
		found := false
		for _, mount := range mounts {
			if readField[string](mount, "Target") == m.Destination {
				putField(mount, "Source", m.Name)
				found = true
			}
		}
		for i, bind := range binds {
			parts := strings.Split(bind, ":")
			if parts[0] == m.Destination && (len(parts) == 1 || len(parts) == 2 && !strings.HasPrefix(parts[1], "/")) {
				binds[i] = m.Name + ":" + bind
				found = true
			} else if len(parts) >= 2 && parts[1] == m.Destination {
				found = true
			}
		}
		if !found {
			mount := fields{}
			putField(mount, "Type", "volume")
			putField(mount, "Source", m.Name)
			putField(mount, "Target", m.Destination)
			putField(mount, "ReadOnly", !m.RW)
			mounts = append(mounts, mount)
		}
	}
	if len(mounts) > 0 {
		putField(host, "Mounts", mounts)
	}
	if len(binds) > 0 {
		putField(host, "Binds", binds)
	}
	// Preserve dynamically allocated published ports as well as explicit ones.
	if len(v.NetworkSettings.Ports) > 0 {
		bindings := readField[fields](host, "PortBindings")
		if bindings == nil {
			bindings = fields{}
		}
		for port, ports := range v.NetworkSettings.Ports {
			if len(ports) > 0 {
				putField(bindings, port, ports)
			}
		}
		putField(host, "PortBindings", bindings)
	}
	nets := map[string]fields{}
	for name, settings := range v.NetworkSettings.Networks {
		endpoint := fields{}
		for _, key := range []string{"IPAMConfig", "Links", "Aliases", "DriverOpts", "GwPriority", "InterfaceName"} {
			if value, ok := settings[key]; ok {
				endpoint[key] = value
			}
		}
		if aliases := readField[[]string](endpoint, "Aliases"); len(aliases) > 0 {
			putField(endpoint, "Aliases", slices.DeleteFunc(aliases, func(alias string) bool { return alias == v.ID || alias == v.ID[:12] }))
		}
		if name != "host" && name != "none" && readField[string](settings, "MacAddress") != "" {
			endpoint["MacAddress"] = settings["MacAddress"]
		}
		nets[name] = endpoint
	}
	putField(cfg, "HostConfig", host)
	putField(cfg, "NetworkingConfig", map[string]any{"EndpointsConfig": nets})
	return cfg, nil
}

func (c *Client) updatePost(ctx context.Context, resource string, query url.Values, body any) (*http.Response, error) {
	var payload []byte
	var err error
	if body != nil {
		payload, err = json.Marshal(body)
		if err != nil {
			return nil, err
		}
	}
	u := *c.baseURL
	u.Path = c.apiPath(resource)
	u.RawQuery = query.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode/100 != 2 {
		defer func() { _ = resp.Body.Close() }()
		var msg struct{ Message string }
		_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&msg)
		return nil, fmt.Errorf("docker %s returned %s: %s", resource, resp.Status, msg.Message)
	}
	return resp, nil
}

func (c *Client) pullUpdate(ctx context.Context, ref, platform string) error {
	resp, err := c.updatePost(ctx, "/images/create", url.Values{"fromImage": {ref}, "platform": {platform}}, nil)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	dec := json.NewDecoder(resp.Body)
	for {
		var message struct {
			Error       string
			ErrorDetail struct{ Message string }
		}
		err = dec.Decode(&message)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if message.ErrorDetail.Message != "" {
			return errors.New(message.ErrorDetail.Message)
		}
		if message.Error != "" {
			return errors.New(message.Error)
		}
	}
}

func (c *Client) renameUpdate(ctx context.Context, id, name string) error {
	return c.change(ctx, http.MethodPost, "/containers/"+id+"/rename", url.Values{"name": {name}})
}
func (c *Client) removeUpdate(ctx context.Context, id string, force bool) error {
	q := url.Values{"v": {"0"}}
	if force {
		q.Set("force", "1")
	}
	return c.change(ctx, http.MethodDelete, "/containers/"+id, q, http.StatusNotFound)
}

var activeImageUpdates sync.Map

var ErrImageUpdateStale = errors.New("image update changed; check for updates again")

// ImageUpdateRecoveryError reports recovery separately from the triggering failure.
type ImageUpdateRecoveryError struct {
	Cause    error
	Restored bool
}

func (e *ImageUpdateRecoveryError) Error() string { return e.Cause.Error() }
func (e *ImageUpdateRecoveryError) Unwrap() error { return e.Cause }

func (c *Client) UpdateContainerImage(ctx context.Context, id string, t ImageUpdateTarget) (string, error) {
	return c.updateContainerImage(ctx, id, t, localServerIdentity())
}

func (c *Client) updateContainerImage(ctx context.Context, id string, t ImageUpdateTarget, server serverContainerIdentity) (newID string, err error) {
	if !fullContainerID(id) || !isImageDigest(t.ObservedID) || localTagKey(t.Reference) == "" {
		return "", errors.New("invalid container update identity")
	}
	if t.CandidateReference == "" {
		t.CandidateReference = t.Reference
	}
	if t.Automatic && (t.Source != "registry" || t.CandidateReference != t.Reference) {
		return "", errors.New("automatic updates require a verified build of the configured tag")
	}
	oldRef, newRef := localTagKey(t.Reference), localTagKey(t.CandidateReference)
	if newRef == "" || oldRef[:strings.LastIndexByte(oldRef, ':')] != newRef[:strings.LastIndexByte(newRef, ':')] {
		return "", errors.New("update requires a tag from the running repository")
	}
	// Multiple HTTP requests can construct separate Clients for one daemon.
	if _, busy := activeImageUpdates.LoadOrStore(id, true); busy {
		return "", errors.New("an image update for this container is in progress")
	}
	defer activeImageUpdates.Delete(id)
	if _, err = c.Negotiate(ctx); err != nil {
		return "", err
	}
	old, err := c.updateInspect(ctx, id)
	if err != nil {
		return "", err
	}
	if old.Image != t.ObservedID || old.ContainerInspect.Config.Image != t.Reference {
		return "", fmt.Errorf("%w: running image changed", ErrImageUpdateStale)
	}
	if err = supportedUpdate(old, server); err != nil {
		return "", err
	}
	if t.Automatic {
		if err = supportedAutomaticUpdate(old); err != nil {
			return "", err
		}
	}
	identity, err := c.RegistryImageIdentity(ctx, id)
	if err != nil {
		return "", err
	}
	if identity.Platform.OS != "linux" || identity.Platform.Architecture == "" {
		return "", errors.New("container updates require a verified Linux image platform")
	}
	p := identity.Platform
	switch t.Source {
	case "local_tag":
		evidence := c.localImageEvidence(ctx).compare(old.ContainerInspect)
		expected := t.ConfigID
		if identity.ManifestID != "" {
			expected = t.ManifestID
		}
		if evidence == nil || evidence.AvailableID != expected || t.CandidateReference != t.Reference {
			return "", fmt.Errorf("%w: local image update changed", ErrImageUpdateStale)
		}
	case "registry":
		if !isImageDigest(t.ConfigID) || !isImageDigest(t.ManifestID) || !reflect.DeepEqual(t.Platform, p) {
			return "", errors.New("registry update lacks a verified platform or immutable digest")
		}
	default:
		return "", errors.New("unsupported image update source")
	}
	if err = c.checkDependents(ctx, old, t.Automatic); err != nil {
		return "", err
	}
	platform := p.OS + "/" + p.Architecture
	if p.Variant != "" {
		platform += "/" + p.Variant
	}
	if t.Source == "registry" {
		if err = c.pullUpdate(ctx, t.CandidateReference, platform); err != nil {
			return "", fmt.Errorf("pull candidate image: %w", err)
		}
	}
	// Capture settings after the pull, and fail closed on changes during staging.
	old, err = c.updateInspect(ctx, id)
	if err != nil {
		return "", err
	}
	if err = supportedUpdate(old, server); err != nil {
		return "", err
	}
	if t.Automatic {
		if err = supportedAutomaticUpdate(old); err != nil {
			return "", err
		}
	}
	name := strings.TrimPrefix(old.Name, "/")
	if name == "" || old.Image != t.ObservedID || old.ContainerInspect.Config.Image != t.Reference {
		return "", fmt.Errorf("%w: container changed during image update", ErrImageUpdateStale)
	}
	cfg, err := replacementConfig(old, t.CandidateReference)
	if err != nil {
		return "", err
	}
	var nonce [12]byte
	if _, err = rand.Read(nonce[:]); err != nil {
		return "", err
	}
	suffix := hex.EncodeToString(nonce[:])
	stage := "runwake-update-" + suffix
	backup := "runwake-previous-" + suffix
	resp, err := c.updatePost(ctx, "/containers/create", url.Values{"name": {stage}, "platform": {platform}}, cfg)
	if err != nil {
		var requestErr *url.Error
		if errors.As(err, &requestErr) {
			return "", c.recoverUnconfirmedStage(ctx, stage, t.CandidateReference, err)
		}
		return "", err
	}
	var created struct{ ID string }
	err = json.NewDecoder(resp.Body).Decode(&created)
	_ = resp.Body.Close()
	if err != nil || !fullContainerID(created.ID) || created.ID == id {
		return "", c.recoverUnconfirmedStage(ctx, stage, t.CandidateReference, errors.New("docker did not confirm the staged container ID"))
	}
	newID = created.ID
	stopAttempt, stopped, renameAttempt := false, false, false
	committed := false
	defer func() {
		if committed {
			return
		}
		recoverCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute)
		defer cancel()
		// Never run both writers against the same volumes. If Docker cannot
		// confirm removal, retain the original for explicit recovery.
		failure := c.removeUpdate(recoverCtx, created.ID, true)
		if failure == nil && renameAttempt {
			current, inspectErr := c.Inspect(recoverCtx, id)
			switch {
			case inspectErr != nil:
				failure = inspectErr
			case current.ID != id:
				failure = errors.New("cannot confirm original container identity")
			case current.Name == "/"+backup:
				failure = c.renameUpdate(recoverCtx, id, name)
				if failure != nil {
					restored, verifyErr := c.Inspect(recoverCtx, id)
					if verifyErr == nil && restored.ID == id && restored.Name == "/"+name {
						failure = nil
					}
				}
			case current.Name != "/"+name:
				failure = errors.New("original container name changed during recovery")
			}
		}
		if failure == nil && stopAttempt {
			if !stopped {
				// A stop response can be lost after Docker actually stopped the original.
				current, inspectErr := c.Inspect(recoverCtx, id)
				stopped = inspectErr == nil && current.ID == id && !current.State.Running
			}
			startErr := c.StartContainer(recoverCtx, id)
			restored, inspectErr := c.Inspect(recoverCtx, id)
			if inspectErr != nil || restored.ID != id || restored.Name != "/"+name || restored.Image != old.Image || !restored.State.Running {
				failure = errors.Join(errors.New("could not verify the original running container"), startErr, inspectErr)
			}
		}
		if failure != nil {
			err = &ImageUpdateRecoveryError{Cause: fmt.Errorf("%s; recovery incomplete for original %.12s and staged %.12s: %w", err.Error(), id, created.ID, failure)}
		} else if stopped {
			err = &ImageUpdateRecoveryError{Cause: err, Restored: true}
		}
	}()
	stageInspect, err := c.updateInspect(ctx, newID)
	if err != nil {
		return "", err
	}
	if d := stageInspect.ImageManifestDescriptor; d != nil {
		if !isImageDigest(t.ManifestID) || d.Digest != t.ManifestID || !d.Platform.matches(imagePlatform(p)) {
			return "", fmt.Errorf("%w: staged image differs from the confirmed platform manifest", ErrImageUpdateStale)
		}
	} else {
		if !isImageDigest(t.ConfigID) || stageInspect.Image != t.ConfigID {
			return "", fmt.Errorf("%w: staged image differs from the confirmed image configuration", ErrImageUpdateStale)
		}
		var image localImageInspect
		if err = c.getJSON(ctx, true, "/images/"+t.ConfigID+"/json", nil, &image); err != nil {
			return "", err
		}
		if image.ID != t.ConfigID || !image.classic() || image.OS != p.OS || image.Architecture != p.Architecture || image.Variant != p.Variant || image.OsVersion != p.OSVersion {
			return "", errors.New("staged image platform could not be verified")
		}
	}
	live, err := c.updateInspect(ctx, id)
	if err != nil {
		return "", err
	}
	if err = supportedUpdate(live, server); err != nil {
		return "", err
	}
	if live.Name != old.Name || live.State.StartedAt != old.State.StartedAt || !reflect.DeepEqual(live.ContainerInspect, old.ContainerInspect) || !reflect.DeepEqual(live.NetworkSettings, old.NetworkSettings) || !reflect.DeepEqual(live.HostConfig, old.HostConfig) || !reflect.DeepEqual(live.Config, old.Config) {
		return "", fmt.Errorf("%w: container changed during image staging", ErrImageUpdateStale)
	}
	if err = c.checkDependents(ctx, live, t.Automatic); err != nil {
		return "", err
	}
	if t.BeforeStop != nil {
		if err = t.BeforeStop(); err != nil {
			return "", err
		}
	}
	stopAttempt = true
	timeout := 10
	if v := readField[*int](old.Config, "StopTimeout"); v != nil {
		timeout = *v
	}
	if err = c.StopContainer(ctx, id, timeout); err != nil {
		return "", err
	}
	stopped = true
	renameAttempt = true
	if err = c.renameUpdate(ctx, id, backup); err != nil {
		return "", err
	}
	if err = c.renameUpdate(ctx, newID, name); err != nil {
		return "", err
	}
	if err = c.StartContainer(ctx, newID); err != nil {
		return "", err
	}
	if err = c.awaitUpdate(ctx, newID); err != nil {
		return "", err
	}
	committed = true
	if err = c.removeUpdate(ctx, id, false); err != nil {
		return newID, fmt.Errorf("replacement %.12s is running; original container %s cleanup failed: %w", newID, backup, err)
	}
	return newID, nil
}

// Docker may have accepted the create even if its HTTP response was lost.
func (c *Client) recoverUnconfirmedStage(ctx context.Context, name, ref string, cause error) error {
	recovery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	v, err := c.Inspect(recovery, name)
	if err == nil && fullContainerID(v.ID) && v.Name == "/"+name && v.Config.Image == ref && v.State.Status == "created" {
		if cleanup := c.removeUpdate(recovery, v.ID, false); cleanup == nil {
			return cause
		}
	}
	return &ImageUpdateRecoveryError{Cause: fmt.Errorf("%w; check for a stopped staging container named %s", cause, name)}
}

func (c *Client) awaitUpdate(ctx context.Context, id string) error {
	readyCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	stableAt := time.Now().Add(3 * time.Second)
	for {
		v, err := c.Inspect(readyCtx, id)
		if err != nil {
			return err
		}
		if v.ID != id || !v.State.Running || v.State.Status != "running" || v.State.Paused || v.State.Restarting || v.RestartCount != 0 {
			return errors.New("replacement failed to stay running")
		}
		if v.State.Health == nil && time.Now().After(stableAt) || v.State.Health != nil && v.State.Health.Status == "healthy" {
			return nil
		}
		if v.State.Health != nil && v.State.Health.Status != "starting" {
			return errors.New("replacement container is unhealthy")
		}
		select {
		case <-readyCtx.Done():
			return fmt.Errorf("waiting for replacement health: %w", readyCtx.Err())
		case <-time.After(time.Second):
		}
	}
}
