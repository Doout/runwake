package provider

import (
	"context"

	"github.com/Doout/runwake/internal/imageregistry"
)

type DockerRegistryImageReader interface {
	RegistryImageIdentity(ctx context.Context, containerID string) (imageregistry.Identity, error)
}

func (p *dockerProvider) RegistryImageIdentity(ctx context.Context, containerID string) (imageregistry.Identity, error) {
	return p.client.RegistryImageIdentity(ctx, containerID)
}
