package dockerapi

import (
	"context"
	"errors"
	"net/url"
	"slices"
)

// DeploymentContainerIDs includes all app-owned containers and any still-present recorded IDs.
// Match recorded IDs even if ownership labels changed, so a retry cannot mistake drift for removal.
func (c *Client) DeploymentContainerIDs(ctx context.Context, appID string, recordedIDs []string) ([]string, error) {
	if !placementKey.MatchString(appID) {
		return nil, errors.New("invalid deployment ownership")
	}
	containers, err := c.ListContainers(ctx)
	if err != nil {
		return nil, err
	}
	if containers == nil {
		return nil, errors.New("runtime did not return a container inventory")
	}
	var ids []string
	for _, container := range containers {
		if container.Labels[deploymentLabel] == appID || slices.Contains(recordedIDs, container.ID) {
			if !fullContainerID(container.ID) {
				return nil, errors.New("runtime returned an invalid deployment container ID")
			}
			ids = append(ids, container.ID)
		}
	}
	return ids, nil
}

// DeploymentVolumeForRetirement identifies a local owned volume left by an incomplete prepare.
func (c *Client) DeploymentVolumeForRetirement(ctx context.Context, appID, placementID string) (string, error) {
	if !placementKey.MatchString(appID) || !placementKey.MatchString(placementID) {
		return "", errors.New("invalid deployment ownership")
	}
	if _, err := c.Negotiate(ctx); err != nil {
		return "", err
	}
	name := deploymentVolumeName(placementID)
	var volumes struct{ Volumes []deploymentVolumeInfo }
	query := url.Values{"filters": {string(mustVolumeFilter(name))}}
	if err := c.getJSON(ctx, true, "/volumes", query, &volumes); err != nil {
		return "", err
	}
	for _, v := range volumes.Volumes {
		if v.Name == name {
			if !v.owned(appID, placementID) {
				return "", errors.New("deployment volume ownership or driver changed")
			}
			return name, nil
		}
	}
	return "", nil
}
