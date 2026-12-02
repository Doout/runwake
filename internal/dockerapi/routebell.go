package dockerapi

import (
	"context"
	"encoding/json"
	"io"
	"net/url"
)

// RoutebellContainers lists Compose containers, including stopped members.
func (c *Client) RoutebellContainers(ctx context.Context) ([]ContainerSummary, error) {
	if _, err := c.Negotiate(ctx); err != nil {
		return nil, err
	}
	resp, err := c.get(ctx, true, "/containers/json", url.Values{
		"all": {"1"}, "filters": {`{"label":["com.docker.compose.project"]}`},
	})
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	var containers []ContainerSummary
	err = json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&containers)
	return containers, err
}
