package dockerapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/storage"
)

const deploymentNFSLabel = "io.runwake.deployment.nfs"
const deploymentNFSTargetLabel = "io.runwake.deployment.nfs.target"
const deploymentLabel = "io.runwake.deployment"
const placementLabel = "io.runwake.placement"
const deploymentDigestLabel = "io.runwake.image.digest"
const deploymentDefaultEnvLabel = "io.runwake.runtime-default-env"

var placementKey = regexp.MustCompile(`^[A-Za-z0-9][a-zA-Z0-9_-]{0,95}$`)
var deploymentImageSyntax = regexp.MustCompile(`^[a-z0-9]+([._-]+[a-z0-9]+)*(/[a-z0-9]+([._-]+[a-z0-9]+)*)*(:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(@sha256:[a-f0-9]{64})?$`)

func deploymentVolumeName(placementID string) string { return "runwake-" + placementID + "-data" }

func mustVolumeFilter(name string) []byte {
	filter, _ := json.Marshal(map[string][]string{"name": {name}})
	return filter
}

func deploymentRepository(ref string) string {
	name, _, _ := strings.Cut(ref, "@")
	canonical := localTagKey(name)
	if last := strings.LastIndex(canonical, ":"); last > strings.LastIndex(canonical, "/") {
		canonical = canonical[:last]
	}
	return canonical
}

func deploymentNFSSource(name string) string { return "/mnt/runwake/" + name + "/data" }

func validateDeploymentNFS(name, target string) error {
	if target == "" || !storage.ValidVolumeName(name) {
		return errors.New("NFS requires a generic volume name and a mount path")
	}
	return nil
}

func validateDeploymentSpec(s model.DeploymentSpec) error {
	if !deploymentImageSyntax.MatchString(s.Image) || deploymentRepository(s.Image) == "" {
		return errors.New("invalid deployment image reference")
	}
	if s.ImageDigest != "" {
		_, digest, _ := strings.Cut(s.ImageDigest, "@")
		if !deploymentImageSyntax.MatchString(s.ImageDigest) || !isImageDigest(digest) || deploymentRepository(s.ImageDigest) != deploymentRepository(s.Image) {
			return errors.New("deployment image digest must identify the same repository")
		}
	}
	if s.VolumePath != "" && (!path.IsAbs(s.VolumePath) || path.Clean(s.VolumePath) != s.VolumePath || s.VolumePath == "/" || strings.ContainsRune(s.VolumePath, 0)) {
		return errors.New("invalid volume mount path")
	}
	if s.NFSVolume != "" {
		if err := validateDeploymentNFS(s.NFSVolume, s.VolumePath); err != nil {
			return err
		}
	}
	if (s.HostPort == 0) != (s.ContainerPort == 0) || s.HostPort < 0 || s.HostPort > 65535 || s.ContainerPort < 0 || s.ContainerPort > 65535 {
		return errors.New("invalid published TCP port")
	}
	return nil
}

func (c *Client) PreflightDeployment(ctx context.Context, s model.DeploymentSpec) error {
	if err := validateDeploymentSpec(s); err != nil {
		return err
	}
	if _, err := c.Negotiate(ctx); err != nil {
		return err
	}
	if s.HostPort == 0 {
		return nil
	}
	var containers []struct {
		Ports []struct {
			PublicPort int
			Type       string
		}
	}
	if err := c.getJSON(ctx, true, "/containers/json", nil, &containers); err != nil {
		return err
	}
	for _, container := range containers {
		for _, p := range container.Ports {
			if p.PublicPort == s.HostPort && p.Type == "tcp" {
				return fmt.Errorf("TCP port %d is already published", s.HostPort)
			}
		}
	}
	return nil
}

type deploymentVolumeInfo struct {
	Name, Driver, Scope string
	Labels, Options     map[string]string
}

func (v deploymentVolumeInfo) owned(appID, placementID string) bool {
	return v.Name == deploymentVolumeName(placementID) && v.Labels[deploymentLabel] == appID && v.Labels[placementLabel] == placementID && v.Driver == "local" && len(v.Options) == 0 && (v.Scope == "" || v.Scope == "local")
}

func checkDeploymentNFS(v ContainerInspect, name, target string) error {
	if err := validateDeploymentNFS(name, target); err != nil {
		return err
	}
	if v.Config.Labels[deploymentNFSLabel] != name || v.Config.Labels[deploymentNFSTargetLabel] != target || len(v.Mounts) != 1 || v.HostConfig.RestartPolicy.Name != "no" {
		return errors.New("unexpected NFS deployment configuration")
	}
	m := v.Mounts[0]
	if m.Type != "bind" || m.Name != "" || m.Source != deploymentNFSSource(name) || m.Destination != target || !m.RW {
		return errors.New("deployment NFS bind mount changed")
	}
	return nil
}

func (c *Client) checkDeploymentMount(ctx context.Context, in ContainerInspect, placementID, volumePath string) error {
	if volumePath == "" && len(in.Mounts) == 0 {
		return nil
	}
	if len(in.Mounts) != 1 || volumePath == "" {
		return errors.New("unexpected deployment mounts")
	}
	m := in.Mounts[0]
	if m.Type != "volume" || m.Destination != volumePath || m.Name != deploymentVolumeName(placementID) || !m.RW {
		return errors.New("deployment data mount changed")
	}
	var v deploymentVolumeInfo
	if err := c.getJSON(ctx, true, "/volumes/"+m.Name, nil, &v); err != nil {
		return err
	}
	if !v.owned(in.Config.Labels[deploymentLabel], placementID) {
		return errors.New("deployment data volume ownership or driver changed")
	}
	return nil
}

func (c *Client) inspectDeploymentContainer(ctx context.Context, appID, placementID, containerID string) (ContainerInspect, error) {
	if !placementKey.MatchString(appID) || !placementKey.MatchString(placementID) || !fullContainerID(containerID) {
		return ContainerInspect{}, errors.New("invalid deployment ownership or full container ID")
	}
	v, err := c.Inspect(ctx, containerID)
	if err != nil {
		return ContainerInspect{}, err
	}
	if v.ID != containerID || v.Config.Labels[deploymentLabel] != appID || v.Config.Labels[placementLabel] != placementID {
		return ContainerInspect{}, errors.New("deployment container ownership changed")
	}
	return v, nil
}

func (c *Client) ownedDeploymentConfig(ctx context.Context, appID, placementID, id string) (updateInspect, error) {
	if !placementKey.MatchString(appID) || !placementKey.MatchString(placementID) || !fullContainerID(id) {
		return updateInspect{}, errors.New("invalid deployment ownership or full container ID")
	}
	if _, err := c.Negotiate(ctx); err != nil {
		return updateInspect{}, err
	}
	raw, err := c.updateInspect(ctx, id)
	if err != nil {
		return updateInspect{}, err
	}
	labels := raw.ContainerInspect.Config.Labels
	if labels[deploymentLabel] != appID || labels[placementLabel] != placementID {
		return updateInspect{}, errors.New("deployment container ownership changed")
	}
	return raw, nil
}

func deploymentReady(raw updateInspect) bool {
	v := raw.ContainerInspect
	if !v.State.Running || v.State.Status != "running" || v.State.Restarting || v.State.Paused {
		return false
	}
	if v.State.Health != nil {
		return v.State.Health.Status == "healthy"
	}
	h := readField[struct{ Test []string }](raw.Config, "Healthcheck")
	return len(h.Test) == 0 || h.Test[0] == "NONE"
}

func deploymentFields(source fields, names ...string) map[string]any {
	out := make(map[string]any, len(names))
	for _, name := range names {
		if raw, ok := source[name]; ok {
			// Decode object members before hashing so semantically identical
			// inspect responses are independent of the daemon's JSON key order.
			var value any
			decoder := json.NewDecoder(bytes.NewReader(raw))
			decoder.UseNumber()
			if decoder.Decode(&value) == nil {
				out[name] = value
			}
		}
	}
	return out
}

func (c *Client) InspectDeployment(ctx context.Context, appID, placementID, id string) (model.DeploymentInstance, error) {
	var out model.DeploymentInstance
	raw, err := c.ownedDeploymentConfig(ctx, appID, placementID, id)
	if err != nil {
		return out, err
	}
	v := raw.ContainerInspect
	// Podman populates daemon-default annotations and ulimits on the first
	// start. Fingerprint the portable app and isolation settings that Runwake
	// recreates; the full ID independently identifies this exact container.
	config := deploymentFields(raw.Config, "Image", "Entrypoint", "Cmd", "User", "WorkingDir", "Labels", "Healthcheck", "ExposedPorts", "Volumes")
	defaults := strings.Split(v.Config.Labels[deploymentDefaultEnvLabel], ",")
	// Podman synthesizes HOME and HOSTNAME on first start. The immutable
	// creation label identifies only defaults absent from both image and app.
	env := readField[[]string](raw.Config, "Env")
	env = slices.DeleteFunc(env, func(entry string) bool {
		key, _, _ := strings.Cut(entry, "=")
		return (key == "HOME" || key == "HOSTNAME") && slices.Contains(defaults, key)
	})
	slices.SortStableFunc(env, func(a, b string) int {
		left, _, _ := strings.Cut(a, "=")
		right, _, _ := strings.Cut(b, "=")
		return strings.Compare(left, right)
	})
	if env == nil {
		env = []string{}
	}
	config["Env"] = env
	host := deploymentFields(raw.HostConfig, "PortBindings", "Binds", "Privileged", "Devices", "CapAdd", "CapDrop", "ReadonlyRootfs", "NetworkMode", "PidMode", "IpcMode", "UsernsMode")
	encoded, err := json.Marshal([]any{id, v.Image, config, host, v.Mounts})
	if err != nil {
		return out, err
	}
	sum := sha256.Sum256(encoded)
	out = model.DeploymentInstance{RestartPolicy: v.HostConfig.RestartPolicy.Name, ContainerID: id, ImageID: v.Image, ImageDigest: v.Config.Labels[deploymentDigestLabel], Running: v.State.Running, Ready: deploymentReady(raw), Fingerprint: hex.EncodeToString(sum[:])}
	for _, m := range v.Mounts {
		if m.Type == "volume" && m.Name == deploymentVolumeName(placementID) {
			out.VolumeName = m.Name
		}
	}
	return out, nil
}

func (c *Client) CheckDeployment(ctx context.Context, appID, placementID, id string, s model.DeploymentSpec) error {
	raw, err := c.ownedDeploymentConfig(ctx, appID, placementID, id)
	if err != nil {
		return err
	}
	v := raw.ContainerInspect
	if s.NFSVolume != "" {
		err = checkDeploymentNFS(v, s.NFSVolume, s.VolumePath)
	} else {
		err = c.checkDeploymentMount(ctx, v, placementID, s.VolumePath)
	}
	if err != nil {
		return err
	}
	if s.ImageDigest != "" && v.Config.Labels[deploymentDigestLabel] != s.ImageDigest {
		return errors.New("deployment image digest changed")
	}
	bindings := readField[map[string][]struct{ HostIP, HostPort string }](raw.HostConfig, "PortBindings")
	if s.HostPort != 0 {
		p := bindings[strconv.Itoa(s.ContainerPort)+"/tcp"]
		if len(bindings) != 1 || len(p) != 1 || p[0].HostPort != strconv.Itoa(s.HostPort) || (p[0].HostIP != "" && p[0].HostIP != "0.0.0.0") {
			return errors.New("deployment port binding changed")
		}
	} else if len(bindings) != 0 {
		return errors.New("unexpected deployment port bindings")
	}
	env := readField[[]string](raw.Config, "Env")
	for k, val := range s.Env {
		if !slices.Contains(env, k+"="+val) {
			return errors.New("deployment environment changed")
		}
	}
	return nil
}

func (c *Client) PrepareDeployment(ctx context.Context, appID, placementID string, s model.DeploymentSpec) (model.DeploymentInstance, error) {
	var out model.DeploymentInstance
	if !placementKey.MatchString(appID) || !placementKey.MatchString(placementID) {
		return out, errors.New("invalid deployment ownership")
	}
	if err := c.PreflightDeployment(ctx, s); err != nil {
		return out, err
	}
	ref := localTagKey(s.Image)
	if _, digest, pinned := strings.Cut(s.Image, "@"); pinned {
		ref = deploymentRepository(s.Image) + "@" + digest
	}
	if s.ImageDigest != "" {
		ref = s.ImageDigest
	}
	if err := c.pullUpdate(ctx, ref, ""); err != nil {
		return out, fmt.Errorf("pull deployment image: %w", err)
	}
	var img struct {
		ID          string
		RepoDigests []string
		Config      struct {
			Volumes map[string]struct{}
			Env     []string
		}
	}
	if err := c.getJSON(ctx, true, "/images/"+ref+"/json", nil, &img); err != nil {
		return out, err
	}
	if !isImageDigest(img.ID) {
		return out, errors.New("runtime did not identify the pulled image")
	}
	for mount := range img.Config.Volumes {
		if mount != s.VolumePath {
			return out, errors.New("image declares additional persistent storage")
		}
	}
	for _, candidate := range img.RepoDigests {
		repo, digest, ok := strings.Cut(candidate, "@")
		if ok && isImageDigest(digest) && deploymentRepository(repo) == deploymentRepository(ref) {
			if _, wanted, pinned := strings.Cut(ref, "@"); pinned && wanted != digest {
				continue
			}
			out.ImageDigest = deploymentRepository(ref) + "@" + digest
			break
		}
	}
	if out.ImageDigest == "" {
		return out, errors.New("pulled image lacks a matching immutable repository digest")
	}
	out.ImageID = img.ID
	labels := map[string]string{
		deploymentLabel: appID, placementLabel: placementID, deploymentDigestLabel: out.ImageDigest,
		"io.runwake.deployment.name": s.Name, "io.runwake.deployment.image": s.Image, "com.centurylinklabs.watchtower.enable": "false",
	}
	var defaults []string
	for _, key := range []string{"HOME", "HOSTNAME"} {
		_, specified := s.Env[key]
		if !specified && !slices.ContainsFunc(img.Config.Env, func(entry string) bool { return strings.HasPrefix(entry, key+"=") }) {
			defaults = append(defaults, key)
		}
	}
	labels[deploymentDefaultEnvLabel] = strings.Join(defaults, ",")
	host := map[string]any{"RestartPolicy": map[string]string{"Name": "no"}}
	body := map[string]any{"Image": img.ID, "Labels": labels, "HostConfig": host}
	if len(s.Env) > 0 {
		env := make([]string, 0, len(s.Env))
		for k, v := range s.Env {
			if k == "" || strings.ContainsAny(k, "=\x00") || strings.ContainsRune(v, 0) {
				return out, errors.New("invalid deployment environment")
			}
			env = append(env, k+"="+v)
		}
		slices.Sort(env)
		body["Env"] = env
	}
	if s.HostPort > 0 {
		key := strconv.Itoa(s.ContainerPort) + "/tcp"
		body["ExposedPorts"] = map[string]any{key: struct{}{}}
		host["PortBindings"] = map[string]any{key: []map[string]string{{"HostPort": strconv.Itoa(s.HostPort)}}}
	}
	if s.NFSVolume != "" {
		labels[deploymentNFSLabel] = s.NFSVolume
		labels[deploymentNFSTargetLabel] = s.VolumePath
		// Mounts requires an existing source. Legacy Binds can create a local directory.
		host["Mounts"] = []map[string]any{{"Type": "bind", "Source": deploymentNFSSource(s.NFSVolume), "Target": s.VolumePath, "ReadOnly": false}}
	} else if s.VolumePath != "" {
		name := deploymentVolumeName(placementID)
		var volumes struct{ Volumes []deploymentVolumeInfo }
		query := url.Values{"filters": {string(mustVolumeFilter(name))}}
		if err := c.getJSON(ctx, true, "/volumes", query, &volumes); err != nil {
			return out, err
		}
		for _, v := range volumes.Volumes {
			if v.Name == name {
				return out, errors.New("target volume already exists")
			}
		}
		resp, err := c.updatePost(ctx, "/volumes/create", nil, map[string]any{"Name": name, "Driver": "local", "Labels": labels})
		if err != nil {
			return out, err
		}
		var vol deploymentVolumeInfo
		err = json.NewDecoder(resp.Body).Decode(&vol)
		_ = resp.Body.Close()
		if err != nil {
			return out, err
		}
		if !vol.owned(appID, placementID) {
			return out, errors.New("runtime did not create an owned local volume")
		}
		out.VolumeName = name
		host["Mounts"] = []map[string]any{{"Type": "volume", "Source": name, "Target": s.VolumePath, "VolumeOptions": map[string]bool{"NoCopy": s.ImageDigest != ""}}}
	}
	resp, err := c.updatePost(ctx, "/containers/create", url.Values{"name": {"runwake-" + placementID}}, body)
	if err != nil {
		return out, err
	}
	var created struct{ ID string }
	err = json.NewDecoder(resp.Body).Decode(&created)
	_ = resp.Body.Close()
	if err != nil {
		return out, err
	}
	if !fullContainerID(created.ID) {
		return out, errors.New("runtime did not return full container ID")
	}
	out.ContainerID = created.ID
	if err = c.CheckDeployment(ctx, appID, placementID, created.ID, s); err != nil {
		return out, err
	}
	staged, err := c.InspectDeployment(ctx, appID, placementID, created.ID)
	if err != nil {
		return out, err
	}
	if staged.Running || staged.ImageID != img.ID || staged.ImageDigest != out.ImageDigest {
		return out, errors.New("runtime returned unexpected staged deployment")
	}
	return staged, nil
}

func (c *Client) deploymentRestartPolicy(ctx context.Context, appID, placementID, id, policy string) error {
	v, err := c.inspectDeploymentContainer(ctx, appID, placementID, id)
	if err != nil {
		return err
	}
	if v.HostConfig.RestartPolicy.Name == policy {
		return nil
	}
	resp, err := c.updatePost(ctx, "/containers/"+id+"/update", nil, map[string]any{"RestartPolicy": map[string]string{"Name": policy}})
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	v, err = c.inspectDeploymentContainer(ctx, appID, placementID, id)
	if err != nil {
		return err
	}
	if v.HostConfig.RestartPolicy.Name != policy {
		return errors.New("runtime did not apply deployment restart policy")
	}
	return nil
}

func (c *Client) StartDeployment(ctx context.Context, appID, placementID, id string) error {
	before, err := c.inspectDeploymentContainer(ctx, appID, placementID, id)
	if err != nil {
		return err
	}
	policy := "always"
	if name := before.Config.Labels[deploymentNFSLabel]; name != "" {
		// An engine restart would bypass the controller's live NFS check.
		policy = "no"
		if err := checkDeploymentNFS(before, name, before.Config.Labels[deploymentNFSTargetLabel]); err != nil {
			return err
		}
	} else {
		for _, m := range before.Mounts {
			if m.Type == "bind" {
				return errors.New("unexpected deployment bind mount")
			}
		}
		if err := c.deploymentRestartPolicy(ctx, appID, placementID, id, policy); err != nil {
			return err
		}
	}
	if err := c.setContainerRunning(ctx, c.httpClient, id, "start", nil, true); err != nil {
		return err
	}
	ready, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	stableAt := time.Now().Add(3 * time.Second)
	for {
		v, err := c.inspectDeploymentContainer(ready, appID, placementID, id)
		if err != nil {
			return err
		}
		if !v.State.Running || v.State.Status != "running" || v.State.Paused || v.State.Restarting || v.RestartCount != before.RestartCount || v.HostConfig.RestartPolicy.Name != policy {
			return errors.New("deployment did not stay running with its active restart policy")
		}
		if v.State.Health == nil && time.Now().After(stableAt) || v.State.Health != nil && v.State.Health.Status == "healthy" {
			return nil
		}
		if v.State.Health != nil && v.State.Health.Status != "starting" {
			return errors.New("deployment is unhealthy")
		}
		select {
		case <-ready.Done():
			return fmt.Errorf("waiting for deployment health: %w", ready.Err())
		case <-time.After(time.Second):
		}
	}
}

func (c *Client) StopDeployment(ctx context.Context, appID, placementID, id string) error {
	if err := c.deploymentRestartPolicy(ctx, appID, placementID, id, "no"); err != nil {
		return err
	}
	before, err := c.inspectDeploymentContainer(ctx, appID, placementID, id)
	if err != nil {
		return err
	}
	if before.State.Running || before.State.Paused || before.State.Restarting {
		if err = c.stopContainer(ctx, id, 30, true); err != nil {
			return err
		}
	}
	v, err := c.inspectDeploymentContainer(ctx, appID, placementID, id)
	if err != nil {
		return err
	}
	if v.State.Running || v.State.Restarting || v.State.Paused || v.HostConfig.RestartPolicy.Name != "no" || (v.State.Status != "created" && v.State.Status != "exited" && v.State.Status != "configured") {
		return errors.New("runtime did not confirm fenced, stopped deployment")
	}
	if before.State.Running && (v.State.OOMKilled || v.State.Dead || v.State.Error != "" || v.State.ExitCode == 137 || before.State.StartedAt != v.State.StartedAt) {
		return errors.New("runtime could not confirm a graceful stop of this deployment lifecycle")
	}
	return nil
}

func (c *Client) RemoveDeployment(ctx context.Context, appID, placementID, id string) error {
	v, err := c.inspectDeploymentContainer(ctx, appID, placementID, id)
	if err != nil {
		return err
	}
	if v.State.Running || v.State.Restarting || v.State.Paused || v.HostConfig.RestartPolicy.Name != "no" {
		return errors.New("deployment must be stopped and fenced before removal")
	}
	return c.change(ctx, http.MethodDelete, "/containers/"+id, url.Values{"v": {"0"}}, http.StatusNotFound)
}

// DeploymentEngineIdentity identifies Docker directly. Podman's compatibility
// API supplies a random ID per request, so the caller binds the reported
// hostname and storage root to the negotiated SSH peer key.
type DeploymentEngineIdentity struct{ DockerID, PodmanHostname, PodmanRoot string }

func (c *Client) DeploymentEngineID(ctx context.Context) (DeploymentEngineIdentity, error) {
	if _, err := c.Negotiate(ctx); err != nil {
		return DeploymentEngineIdentity{}, err
	}
	var info struct{ ID, Name, DockerRootDir, BuildahVersion string }
	if err := c.getJSON(ctx, true, "/info", nil, &info); err != nil {
		return DeploymentEngineIdentity{}, err
	}
	if info.BuildahVersion != "" {
		if !path.IsAbs(info.DockerRootDir) || strings.TrimSpace(info.Name) == "" {
			return DeploymentEngineIdentity{}, errors.New("runtime did not identify its hostname and storage root")
		}
		return DeploymentEngineIdentity{PodmanHostname: info.Name, PodmanRoot: info.DockerRootDir}, nil
	}
	if strings.TrimSpace(info.ID) == "" {
		return DeploymentEngineIdentity{}, errors.New("runtime did not provide a stable engine ID")
	}
	return DeploymentEngineIdentity{DockerID: info.ID}, nil
}
