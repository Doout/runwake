package provider

import (
	"context"

	"github.com/Doout/runwake/internal/dockerapi"

	"github.com/Doout/runwake/internal/imageregistry"
)

type DockerRegistryImageReader interface {
	RegistryImageIdentity(ctx context.Context, containerID string) (imageregistry.Identity, error)
}

func (p *dockerProvider) RegistryImageIdentity(ctx context.Context, containerID string) (imageregistry.Identity, error) {
	return p.client.RegistryImageIdentity(ctx, containerID)
}

// DockerRegistryInventory discovers candidates without collecting log, metric,
// mount or network details. Each ID is verified again by RegistryImageIdentity.
type DockerRegistryInventory interface {
	RunningDockerContainerIDs(ctx context.Context) ([]string, error)
}

func (p *dockerProvider) RunningDockerContainerIDs(ctx context.Context) ([]string, error) {
	containers, err := p.client.ListContainers(ctx)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(containers))
	for _, container := range containers {
		if container.State == "running" {
			ids = append(ids, container.ID)
		}
	}
	return ids, nil
}

func (p *dockerProvider) CloseIdleConnections() { p.client.CloseIdleConnections() }

type DockerImageUpdater interface {
	DockerRegistryImageReader
	UpdateContainerImage(ctx context.Context, containerID string, target dockerapi.ImageUpdateTarget) (string, error)
}

type DockerManualUpdateInspector interface {
	ManualUpdateIdentity(ctx context.Context, containerID string) (dockerapi.AutoUpdateContainer, error)
}

func (p *dockerProvider) ManualUpdateIdentity(ctx context.Context, id string) (dockerapi.AutoUpdateContainer, error) {
	return p.client.ManualUpdateIdentity(ctx, id)
}

func (p *dockerProvider) UpdateContainerImage(ctx context.Context, id string, target dockerapi.ImageUpdateTarget) (string, error) {
	return p.client.UpdateContainerImage(ctx, id, target)
}

type DockerAutoUpdateInspector interface {
	AutoUpdateIdentity(ctx context.Context, containerID string) (imageregistry.Identity, string, error)
}

type DockerAutoUpdateBatchInspector interface {
	AutoUpdateIdentities(ctx context.Context, containerIDs []string) (map[string]dockerapi.AutoUpdateContainer, error)
}

func (p *dockerProvider) AutoUpdateIdentity(ctx context.Context, id string) (imageregistry.Identity, string, error) {
	return p.client.AutoUpdateIdentity(ctx, id)
}

func (p *dockerProvider) AutoUpdateIdentities(ctx context.Context, ids []string) (map[string]dockerapi.AutoUpdateContainer, error) {
	return p.client.AutoUpdateIdentities(ctx, ids)
}
