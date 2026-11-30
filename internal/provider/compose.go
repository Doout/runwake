package provider

import (
	"context"

	"github.com/Doout/runwake/internal/dockerapi"
)

type DockerComposeController interface {
	ApplyComposeTarget(ctx context.Context, project, action string, target dockerapi.ComposeTarget) error
	ComposePlan(ctx context.Context, project, service, action string) (dockerapi.ComposePlan, error)
}

func (p *dockerProvider) ComposePlan(ctx context.Context, project, service, action string) (dockerapi.ComposePlan, error) {
	return p.client.ComposePlan(ctx, p.connection.ID, project, service, action)
}

func (p *dockerProvider) ApplyComposeTarget(ctx context.Context, project, action string, target dockerapi.ComposeTarget) error {
	return p.client.ApplyComposeTarget(ctx, project, action, target)
}
