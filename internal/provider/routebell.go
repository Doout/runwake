package provider

import (
	"context"

	"github.com/Doout/runwake/internal/dockerapi"
)

// RoutebellInventory reads stopped and running members without inspecting or starting them.
type RoutebellInventory interface {
	RoutebellContainers(ctx context.Context) ([]dockerapi.ContainerSummary, error)
}

func (p *dockerProvider) RoutebellContainers(ctx context.Context) ([]dockerapi.ContainerSummary, error) {
	return p.client.RoutebellContainers(ctx)
}
