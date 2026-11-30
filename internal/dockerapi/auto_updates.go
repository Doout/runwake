package dockerapi

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/Doout/runwake/internal/imageregistry"
)

const watchtowerEnable = "com.centurylinklabs.watchtower.enable"
const watchtowerScope = "com.centurylinklabs.watchtower.scope"
const runwakeWorker = "io.runwake.update-worker"

type AutoUpdateContainer struct {
	Identity       imageregistry.Identity
	Name           string
	ComposeProject string
}

func isWatchtowerImage(reference string) bool {
	image, _, _ := strings.Cut(reference, "@")
	if colon := strings.LastIndexByte(image, ':'); colon > strings.LastIndexByte(image, '/') {
		image = image[:colon]
	}
	for _, repository := range []string{"containrrr/watchtower", "nickfedor/watchtower", "nicholas-fedor/watchtower"} {
		if image == repository || strings.HasSuffix(image, "/"+repository) {
			return true
		}
	}
	return false
}

func hasExternalWatchtower(items []ContainerSummary) bool {
	for _, item := range items {
		if item.State != "running" && item.State != "restarting" && item.State != "paused" {
			continue
		}
		if item.Labels[runwakeWorker] == "true" && item.Labels[watchtowerScope] != "" {
			// The scoped Runwake template opts in by label.
			continue
		}
		if isWatchtowerImage(item.Image) || item.Labels[runwakeWorker] == "true" {
			return true
		}
	}
	return false
}

func checkWatchtowerOwnership(v updateInspect, external bool) error {
	labels := v.ContainerInspect.Config.Labels
	watchtower, _ := strconv.ParseBool(labels[watchtowerEnable])
	if watchtower || labels[runwakeWorker] == "true" || isWatchtowerImage(v.ContainerInspect.Config.Image) {
		return errors.New("containers and workers managed by Watchtower cannot use Runwake automatic updates")
	}
	if external && labels[watchtowerEnable] != "false" {
		return errors.New("an external Watchtower worker is active; exclude this container from Watchtower before enrolling it")
	}
	return nil
}

func supportedAutomaticUpdate(v updateInspect) error {
	if !imageregistry.SupportsMutableTag(v.ContainerInspect.Config.Image) {
		return errors.New("automatic updates require a mutable Docker Hub or GHCR tag, or a supported LinuxServer alias")
	}
	return nil
}

func (c *Client) AutoUpdateIdentity(ctx context.Context, id string) (imageregistry.Identity, string, error) {
	items, err := c.AutoUpdateIdentities(ctx, []string{id})
	if err != nil {
		return imageregistry.Identity{}, "", err
	}
	return items[id].Identity, items[id].Name, nil
}

func (c *Client) AutoUpdateIdentities(ctx context.Context, ids []string) (map[string]AutoUpdateContainer, error) {
	items, err := c.ListContainers(ctx)
	if err != nil {
		return nil, errors.New("could not verify external Watchtower ownership on the Docker connection")
	}
	external := hasExternalWatchtower(items)
	server := localServerIdentity()
	verified := make(map[string]AutoUpdateContainer, len(ids))
	for _, id := range ids {
		item, err := c.autoUpdateIdentity(ctx, id, server, external)
		if err != nil {
			return nil, fmt.Errorf("container %.12s: %w", id, err)
		}
		verified[id] = item
	}
	return verified, nil
}

func (c *Client) autoUpdateIdentity(ctx context.Context, id string, server serverContainerIdentity, external bool) (AutoUpdateContainer, error) {
	if !fullContainerID(id) {
		return AutoUpdateContainer{}, errors.New("a full Docker container ID is required")
	}
	v, err := c.updateInspect(ctx, id)
	if err != nil {
		return AutoUpdateContainer{}, errors.New("could not verify the Docker container")
	}
	if err := supportedUpdate(v, server); err != nil {
		return AutoUpdateContainer{}, err
	}
	if err := checkWatchtowerOwnership(v, external); err != nil {
		return AutoUpdateContainer{}, err
	}
	if err := supportedAutomaticUpdate(v); err != nil {
		return AutoUpdateContainer{}, err
	}
	identity := c.registryImageIdentity(ctx, v.ContainerInspect)
	if identity.Platform.OS != "linux" || identity.Platform.Architecture == "" || !isImageDigest(identity.ObservedID) || (identity.ManifestID == "" && identity.ConfigID == "") {
		return AutoUpdateContainer{}, errors.New("automatic updates require a verifiable Linux image platform")
	}
	return AutoUpdateContainer{Identity: identity, Name: strings.TrimPrefix(v.Name, "/"), ComposeProject: v.ContainerInspect.Config.Labels["com.docker.compose.project"]}, nil
}
