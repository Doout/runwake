package dockerapi

import (
	"context"
	"errors"
	"strings"
)

var ErrDeploymentOwned = errors.New("manage this container through its Runwake deployment")

// DeploymentOwned identifies containers created by Runwake's deployment controller.
func DeploymentOwned(labels map[string]string) bool {
	return labels[deploymentLabel] != "" && labels[placementLabel] != ""
}

// Resolve the legacy restart/delete APIs' abbreviated IDs before mutating.
// A hexadecimal container name can otherwise resolve to a different container.
func (c *Client) unmanagedMutationID(ctx context.Context, requested string) (string, error) {
	in, err := c.Inspect(ctx, requested)
	if err != nil {
		return "", err
	}
	if len(requested) < 12 || !fullContainerID(in.ID) || !strings.HasPrefix(in.ID, requested) {
		return "", errors.New("container identity does not match the requested ID")
	}
	if DeploymentOwned(in.Config.Labels) {
		return "", ErrDeploymentOwned
	}
	return in.ID, nil
}
