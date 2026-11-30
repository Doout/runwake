package dockerapi

import (
	"context"
	"errors"
	"strings"

	"github.com/Doout/runwake/internal/imageregistry"
)

// ManualUpdateIdentity reads metadata without applying automatic enrollment rules.
func (c *Client) ManualUpdateIdentity(ctx context.Context, id string) (AutoUpdateContainer, error) {
	container, err := c.Inspect(ctx, id)
	if err != nil || container.ID != id {
		return AutoUpdateContainer{}, errors.New("could not verify the Docker container")
	}
	return AutoUpdateContainer{Identity: c.registryImageIdentity(ctx, container), Name: strings.TrimPrefix(container.Name, "/"), ComposeProject: container.Config.Labels["com.docker.compose.project"]}, nil
}

func (c *Client) CloseIdleConnections() { c.httpClient.CloseIdleConnections() }

func (c *Client) RegistryImageIdentity(ctx context.Context, containerID string) (imageregistry.Identity, error) {
	container, err := c.Inspect(ctx, containerID)
	if err != nil {
		return imageregistry.Identity{}, err
	}
	if container.ID != containerID {
		return imageregistry.Identity{}, errors.New("container identity does not match the requested ID")
	}
	return c.registryImageIdentity(ctx, container), nil
}

func (c *Client) registryImageIdentity(ctx context.Context, container ContainerInspect) imageregistry.Identity {
	id := imageregistry.Identity{Reference: container.Config.Image, Running: container.State.Running}
	if isImageDigest(container.Image) {
		id.ObservedID = container.Image
	}
	if !id.Running {
		return id
	}
	if d := container.ImageManifestDescriptor; d != nil {
		if isImageDigest(d.Digest) {
			id.ManifestID = d.Digest
			id.Platform = imageregistry.Platform{OS: d.Platform.OS, Architecture: d.Platform.Architecture, Variant: d.Platform.Variant, OSVersion: d.Platform.OSVersion, OSFeatures: d.Platform.OSFeatures}
		}
		return id
	}
	if id.ObservedID == "" {
		return id
	}
	// Older Engine APIs can expose an index ID without a platform descriptor.
	// Only the classic image store unambiguously identifies a config by image ID.
	var im localImageInspect
	if c.getJSON(ctx, true, "/images/"+id.ObservedID+"/json", nil, &im) == nil && im.ID == id.ObservedID && im.classic() {
		id.ConfigID = im.ID
		id.Platform = imageregistry.Platform{OS: im.OS, Architecture: im.Architecture, Variant: im.Variant, OSVersion: im.OsVersion}
	}
	return id
}
