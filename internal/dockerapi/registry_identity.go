package dockerapi

import (
	"context"
	"errors"

	"github.com/Doout/runwake/internal/imageregistry"
)

func (c *Client) RegistryImageIdentity(ctx context.Context, containerID string) (imageregistry.Identity, error) {
	// The direct provider creates a short-lived Docker transport per check.
	defer c.httpClient.CloseIdleConnections()
	container, err := c.Inspect(ctx, containerID)
	if err != nil {
		return imageregistry.Identity{}, err
	}
	if container.ID != containerID {
		return imageregistry.Identity{}, errors.New("container identity does not match the requested ID")
	}
	id := imageregistry.Identity{Reference: container.Config.Image, Running: container.State.Running}
	if isImageDigest(container.Image) {
		id.ObservedID = container.Image
	}
	if !id.Running {
		return id, nil
	}
	if d := container.ImageManifestDescriptor; d != nil {
		if isImageDigest(d.Digest) {
			id.ManifestID = d.Digest
			id.Platform = imageregistry.Platform{OS: d.Platform.OS, Architecture: d.Platform.Architecture, Variant: d.Platform.Variant, OSVersion: d.Platform.OSVersion, OSFeatures: d.Platform.OSFeatures}
		}
		return id, nil
	}
	if id.ObservedID == "" {
		return id, nil
	}
	// Older Engine APIs can expose an index ID without a platform descriptor.
	// Only the classic image store unambiguously identifies a config by image ID.
	var im localImageInspect
	if c.getJSON(ctx, true, "/images/"+id.ObservedID+"/json", nil, &im) == nil && im.ID == id.ObservedID && im.classic() {
		id.ConfigID = im.ID
		id.Platform = imageregistry.Platform{OS: im.OS, Architecture: im.Architecture, Variant: im.Variant, OSVersion: im.OsVersion}
	}
	return id, nil
}
