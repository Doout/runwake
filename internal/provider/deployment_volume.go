package provider

import (
	"context"
	"errors"

	"github.com/Doout/runwake/internal/model"
)

type DeploymentVolumeTransfer interface {
	CopyDeploymentVolume(ctx context.Context, target DeploymentRuntime, appID string, source, dest model.DeploymentPlacement, volumePath string) error
}

type DeploymentVolumePreflight interface {
	PreflightDeploymentVolume(ctx context.Context) error
}

func (p *dockerProvider) PreflightDeploymentVolume(ctx context.Context) error {
	return p.client.PreflightDeploymentVolume(ctx)
}

func (p *dockerProvider) CopyDeploymentVolume(ctx context.Context, target DeploymentRuntime, appID string, source, dest model.DeploymentPlacement, volumePath string) error {
	dst, ok := target.(*dockerProvider)
	if !ok {
		return errors.New("volume transfer requires two direct container engines")
	}
	return p.client.CopyDeploymentVolume(ctx, dst.client, appID, source, dest, volumePath)
}
