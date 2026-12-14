package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/store"
)

var (
	errManagedRouteMissing   = errors.New("managed hostname is unclaimed")
	errManagedRouteConflict  = errors.New("managed hostname ownership or revision changed")
	errManagedRouteUncertain = errors.New("managed route state was not confirmed by Routebell")
	errManagedRouteDraining  = fmt.Errorf("%w: target is draining", errManagedRouteUncertain)

	managedDNSLabel      = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)
	managedRoutePrefix   = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,61}$`)
	managedRouteAlias    = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$`)
	managedRouteRevision = regexp.MustCompile(`^[!-~]{1,128}$`)
)

const (
	managedRouteTimeout      = 3 * time.Second
	managedRouteDrainTimeout = 15 * time.Second
	managedRouteDrainPoll    = 150 * time.Millisecond
	managedRouteDrainingBody = "target is draining"
)

type managedRoutesConfig struct {
	Socket  string            `json:"socket"`
	Suffix  string            `json:"suffix"`
	Prefix  string            `json:"prefix"`
	Nodes   map[string]string `json:"nodes"`
	PortMin int               `json:"port_min"`
	PortMax int               `json:"port_max"`
}

type managedRouteNode struct {
	alias       string
	endpointKey string
	createdAt   time.Time
}

type managedRoutesClient struct {
	suffix, prefix   string
	portMin, portMax int
	nodes            map[string]managedRouteNode
	client           *http.Client
}

type managedRoutingOptions struct {
	Suffix        string   `json:"suffix"`
	Prefix        string   `json:"prefix"`
	PortMin       int      `json:"port_min"`
	PortMax       int      `json:"port_max"`
	ConnectionIDs []string `json:"connection_ids"`
}

type managedRouteBackend struct {
	Node string `json:"node"`
	Port int    `json:"port"`
}

type managedRouteRecord struct {
	Hostname string `json:"hostname"`
	Owner    string `json:"owner"`
	Revision string `json:"revision"`
	managedRouteBackend
}

func newManagedRoutesClient(configPath string, state *store.Store) (*managedRoutesClient, error) {
	if configPath == "" {
		return nil, nil
	}
	config, err := readManagedRoutesConfig(configPath)
	if err != nil {
		return nil, fmt.Errorf("RUNWAKE_MANAGED_ROUTES_FILE: %w", err)
	}
	result := &managedRoutesClient{
		suffix: config.Suffix, prefix: config.Prefix, portMin: config.PortMin, portMax: config.PortMax,
		nodes: make(map[string]managedRouteNode, len(config.Nodes)),
		client: &http.Client{
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, "unix", config.Socket)
				},
				DisableKeepAlives:      true,
				MaxResponseHeaderBytes: 8 << 10,
			},
			Timeout: managedRouteTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}
	for id, alias := range config.Nodes {
		if connection, found := state.GetConnection(id); found && directDocker(connection) && connection.Docker != nil {
			result.nodes[id] = managedRouteNode{alias: alias, endpointKey: deploymentEndpointKey(connection), createdAt: connection.CreatedAt}
		}
	}
	return result, nil
}

func readManagedRoutesConfig(configPath string) (managedRoutesConfig, error) {
	var config managedRoutesConfig
	// #nosec G304 -- the configuration path is supplied by the server operator at startup.
	file, err := os.Open(configPath)
	if err != nil {
		return config, err
	}
	defer func() { _ = file.Close() }()
	const maxSize = 64 << 10
	raw, err := io.ReadAll(io.LimitReader(file, maxSize+1))
	if err != nil || len(raw) > maxSize {
		return config, errors.New("could not read managed routes configuration")
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&config) != nil || decoder.Decode(new(any)) != io.EOF {
		return config, errors.New("invalid managed routes configuration")
	}
	if !filepath.IsAbs(config.Socket) || strings.ContainsRune(config.Socket, 0) {
		return config, errors.New("managed routes socket requires an absolute path")
	}
	if len(config.Suffix) > 251 || !strings.Contains(config.Suffix, ".") || strings.HasSuffix(config.Suffix, ".") || net.ParseIP(config.Suffix) != nil {
		return config, errors.New("invalid managed route DNS suffix")
	}
	for _, label := range strings.Split(config.Suffix, ".") {
		if !managedDNSLabel.MatchString(label) {
			return config, errors.New("invalid managed route DNS suffix")
		}
	}
	if !managedRoutePrefix.MatchString(config.Prefix) {
		return config, errors.New("invalid managed route DNS prefix")
	}
	if config.PortMin < 1024 || config.PortMin > config.PortMax || config.PortMax > 65535 {
		return config, errors.New("invalid managed route port range")
	}
	if len(config.Nodes) == 0 {
		return config, errors.New("managed routes require at least one configured node")
	}
	aliases := make(map[string]bool, len(config.Nodes))
	for id, alias := range config.Nodes {
		if !managedRouteAlias.MatchString(id) || !managedDNSLabel.MatchString(alias) || aliases[alias] {
			return config, errors.New("managed routes require valid connection IDs and unique node aliases")
		}
		aliases[alias] = true
	}
	return config, nil
}

func (c *managedRoutesClient) hostname(app string) string {
	if c == nil || !deploymentName.MatchString(app) {
		return ""
	}
	label := c.prefix + app
	hostname := label + "." + c.suffix
	if !managedDNSLabel.MatchString(label) || len(hostname) > 253 {
		return ""
	}
	return hostname
}

func (c *managedRoutesClient) matchesHostname(hostname string) bool {
	if c == nil {
		return false
	}
	label, ok := strings.CutSuffix(hostname, "."+c.suffix)
	app, hasPrefix := strings.CutPrefix(label, c.prefix)
	return ok && hasPrefix && c.hostname(app) == hostname
}

func (c *managedRoutesClient) nodeAlias(connection model.Connection) string {
	if c == nil || !connection.CanManageDocker() || connection.Docker == nil {
		return ""
	}
	node, exists := c.nodes[connection.ID]
	if !exists || !node.createdAt.Equal(connection.CreatedAt) || node.endpointKey != deploymentEndpointKey(connection) {
		return ""
	}
	return node.alias
}

func (c *managedRoutesClient) options(state *store.Store) *managedRoutingOptions {
	if c == nil {
		return nil
	}
	options := &managedRoutingOptions{
		Suffix: c.suffix, Prefix: c.prefix, PortMin: c.portMin, PortMax: c.portMax,
		ConnectionIDs: []string{},
	}
	for _, connection := range state.ListConnections() {
		if c.nodeAlias(connection) != "" {
			options.ConnectionIDs = append(options.ConnectionIDs, connection.ID)
		}
	}
	slices.Sort(options.ConnectionIDs)
	return options
}

func (c *managedRoutesClient) backend(connection model.Connection, port int) (managedRouteBackend, error) {
	alias := c.nodeAlias(connection)
	if alias == "" {
		return managedRouteBackend{}, errors.New("connection is not configured for managed routes")
	}
	if port < c.portMin || port > c.portMax {
		return managedRouteBackend{}, errors.New("published TCP port is outside the managed route port range")
	}
	return managedRouteBackend{Node: alias, Port: port}, nil
}

func (c *managedRoutesClient) call(ctx context.Context, method, hostname string, input any) (int, []byte, error) {
	if !c.matchesHostname(hostname) {
		return 0, nil, errManagedRouteConflict
	}
	var body io.Reader
	if input != nil {
		raw, err := json.Marshal(input)
		if err != nil {
			return 0, nil, errManagedRouteUncertain
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://routebell", body)
	if err != nil {
		return 0, nil, errManagedRouteUncertain
	}
	req.URL.Path = "/v1/routes/" + hostname
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return 0, nil, errManagedRouteUncertain
	}
	defer func() { _ = resp.Body.Close() }()
	mayBeDraining := method == http.MethodGet && resp.StatusCode == http.StatusServiceUnavailable
	if resp.StatusCode != http.StatusOK && !mayBeDraining {
		return resp.StatusCode, nil, nil
	}
	const maxSize = 8 << 10
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxSize+1))
	if err != nil || len(raw) > maxSize {
		return 0, nil, errManagedRouteUncertain
	}
	return resp.StatusCode, raw, nil
}

func decodeManagedRoute(hostname string, raw []byte) (managedRouteRecord, error) {
	// Pointers distinguish an explicitly suspended route from incomplete JSON.
	var result struct {
		Hostname string  `json:"hostname"`
		Owner    string  `json:"owner"`
		Revision string  `json:"revision"`
		Node     *string `json:"node"`
		Port     *int    `json:"port"`
	}
	if json.Unmarshal(raw, &result) != nil || result.Hostname != hostname || !managedRouteAlias.MatchString(result.Owner) ||
		!managedRouteRevision.MatchString(result.Revision) || result.Node == nil || result.Port == nil {
		return managedRouteRecord{}, errManagedRouteUncertain
	}
	node, port := *result.Node, *result.Port
	if (node != "" || port != 0) && (!managedDNSLabel.MatchString(node) || port < 1024 || port > 65535) {
		return managedRouteRecord{}, errManagedRouteUncertain
	}
	return managedRouteRecord{Hostname: hostname, Owner: result.Owner, Revision: result.Revision, managedRouteBackend: managedRouteBackend{Node: node, Port: port}}, nil
}

func (c *managedRoutesClient) get(ctx context.Context, hostname string) (managedRouteRecord, error) {
	status, raw, err := c.call(ctx, http.MethodGet, hostname, nil)
	if err != nil {
		return managedRouteRecord{}, err
	}
	switch status {
	case http.StatusOK:
		return decodeManagedRoute(hostname, raw)
	case http.StatusNotFound:
		return managedRouteRecord{}, errManagedRouteMissing
	case http.StatusConflict:
		return managedRouteRecord{}, errManagedRouteConflict
	case http.StatusServiceUnavailable:
		if string(raw) == managedRouteDrainingBody {
			return managedRouteRecord{}, errManagedRouteDraining
		}
		return managedRouteRecord{}, errManagedRouteUncertain
	default:
		return managedRouteRecord{}, errManagedRouteUncertain
	}
}

func (c *managedRoutesClient) put(ctx context.Context, hostname, owner, expectedRevision string, backend managedRouteBackend) (managedRouteRecord, error) {
	if !c.matchesHostname(hostname) || !managedRouteAlias.MatchString(owner) || (expectedRevision != "" && !managedRouteRevision.MatchString(expectedRevision)) {
		return managedRouteRecord{}, errManagedRouteConflict
	}
	if backend != (managedRouteBackend{}) {
		if backend.Port < c.portMin || backend.Port > c.portMax {
			return managedRouteRecord{}, errManagedRouteConflict
		}
		validNode := false
		for _, node := range c.nodes {
			if node.alias == backend.Node {
				validNode = true
				break
			}
		}
		if !validNode {
			return managedRouteRecord{}, errManagedRouteConflict
		}
	}
	input := struct {
		Owner            string `json:"owner"`
		ExpectedRevision string `json:"expected_revision"`
		managedRouteBackend
	}{Owner: owner, ExpectedRevision: expectedRevision, managedRouteBackend: backend}
	status, raw, err := c.call(ctx, http.MethodPut, hostname, input)
	matches := func(record managedRouteRecord) bool {
		return record.Owner == owner && record.Revision != expectedRevision && record.managedRouteBackend == backend
	}
	if err == nil && status == http.StatusOK {
		if record, decodeErr := decodeManagedRoute(hostname, raw); decodeErr == nil && matches(record) {
			return record, nil
		}
	}
	// A lost acknowledgement or a 409 during drain may follow the commit.
	record, readErr := c.get(ctx, hostname)
	if status == http.StatusConflict && expectedRevision != "" && backend == (managedRouteBackend{}) && errors.Is(readErr, errManagedRouteDraining) {
		record, readErr = c.awaitDrain(ctx, hostname)
	}
	if readErr == nil && matches(record) {
		return record, nil
	}
	if errors.Is(readErr, errManagedRouteUncertain) || status != http.StatusConflict {
		return managedRouteRecord{}, errManagedRouteUncertain
	}
	return managedRouteRecord{}, errManagedRouteConflict
}

// Routebell closes new admissions when it suspends a route. A settled GET
// confirms the previous backend no longer has a live request using its port.
func (c *managedRoutesClient) awaitDrain(ctx context.Context, hostname string) (managedRouteRecord, error) {
	ctx, cancel := context.WithTimeout(ctx, managedRouteDrainTimeout)
	defer cancel()
	ticker := time.NewTicker(managedRouteDrainPoll)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return managedRouteRecord{}, errManagedRouteUncertain
		case <-ticker.C:
			record, err := c.get(ctx, hostname)
			if !errors.Is(err, errManagedRouteDraining) {
				return record, err
			}
		}
	}
}

func (c *managedRoutesClient) delete(ctx context.Context, hostname, owner, expectedRevision string) error {
	if !c.matchesHostname(hostname) || !managedRouteAlias.MatchString(owner) || !managedRouteRevision.MatchString(expectedRevision) {
		return errManagedRouteConflict
	}
	input := struct {
		Owner            string `json:"owner"`
		ExpectedRevision string `json:"expected_revision"`
	}{Owner: owner, ExpectedRevision: expectedRevision}
	status, _, err := c.call(ctx, http.MethodDelete, hostname, input)
	if err == nil && status == http.StatusNoContent {
		return nil
	}
	_, readErr := c.get(ctx, hostname)
	if errors.Is(readErr, errManagedRouteMissing) {
		return nil
	}
	if !errors.Is(readErr, errManagedRouteUncertain) && status == http.StatusConflict {
		return errManagedRouteConflict
	}
	return errManagedRouteUncertain
}
