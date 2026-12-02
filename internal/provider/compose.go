package provider

import (
	"context"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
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

// DockerComposeStopEvidence preserves the stop lifecycle after target validation.
type DockerComposeStopEvidence interface {
	ApplyComposeTargetWithEvidence(ctx context.Context, project, action string, target dockerapi.ComposeTarget) (*model.DockerWorkload, error)
}

func (p *dockerProvider) ApplyComposeTargetWithEvidence(ctx context.Context, project, action string, target dockerapi.ComposeTarget) (*model.DockerWorkload, error) {
	return p.client.ApplyComposeTargetWithEvidence(ctx, project, action, target)
}
