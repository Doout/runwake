package provider

import "context"

// DeploymentRetirementRuntime can inventory an app's containers, including stopped instances.
type DeploymentRetirementRuntime interface {
	DeploymentContainerIDs(ctx context.Context, appID string, recordedIDs []string) ([]string, error)
	DeploymentVolumeForRetirement(ctx context.Context, appID, placementID string) (string, error)
}

func (p *dockerProvider) DeploymentContainerIDs(ctx context.Context, appID string, recordedIDs []string) ([]string, error) {
	return p.client.DeploymentContainerIDs(ctx, appID, recordedIDs)
}

func (p *dockerProvider) DeploymentVolumeForRetirement(ctx context.Context, appID, placementID string) (string, error) {
	return p.client.DeploymentVolumeForRetirement(ctx, appID, placementID)
}
