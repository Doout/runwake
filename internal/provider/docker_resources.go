package provider

import (
	"context"

	"github.com/Doout/runwake/internal/model"
)

type DockerResourceReader interface {
	ResourceInventory(ctx context.Context) (model.DockerResourceInventory, error)
}

func (p *dockerProvider) ResourceInventory(ctx context.Context) (model.DockerResourceInventory, error) {
	return p.client.ResourceInventory(ctx, p.connection.ID)
}
