package dockerapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"slices"
	"sort"
	"strings"

	"github.com/Doout/runwake/internal/model"
)

type ComposeTarget struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Service string   `json:"service"`
	State   string   `json:"state"`
	Status  string   `json:"status"`
	Detail  string   `json:"detail,omitempty"`
	After   []string `json:"after,omitempty"`
}

type ComposePlan struct {
	Connection string          `json:"connection_id"`
	Project    string          `json:"project"`
	Service    string          `json:"service,omitempty"`
	Action     string          `json:"action"`
	Targets    []ComposeTarget `json:"targets"`
	Revision   string          `json:"revision"`
	Status     string          `json:"status"`
}

func (c *Client) ComposePlan(ctx context.Context, connection, project, service, action string) (ComposePlan, error) {
	if _, err := c.Negotiate(ctx); err != nil {
		return ComposePlan{}, err
	}
	labels := []string{"com.docker.compose.project=" + project}
	if service != "" {
		labels = append(labels, "com.docker.compose.service="+service)
	}
	filters, err := json.Marshal(map[string][]string{"label": labels})
	if err != nil {
		return ComposePlan{}, err
	}
	resp, err := c.get(ctx, true, "/containers/json", url.Values{"all": {"1"}, "filters": {string(filters)}})
	if err != nil {
		return ComposePlan{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	var containers []ContainerSummary
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&containers); err != nil {
		return ComposePlan{}, err
	}
	return buildComposePlan(containers, connection, project, service, action)
}

var ErrComposeScopeLimit = errors.New("compose operations support up to 128 containers at once; select a smaller service scope")

func isComposeOneOff(labels map[string]string) bool {
	value := labels["com.docker.compose.oneoff"]
	return value != "" && !strings.EqualFold(value, "false") && value != "0"
}

func buildComposePlan(containers []ContainerSummary, connection, project, service, action string) (ComposePlan, error) {
	p := ComposePlan{Connection: connection, Project: project, Service: service, Action: action, Status: "preview", Targets: []ComposeTarget{}}
	byService := map[string][]ComposeTarget{}
	deps := map[string][]string{}
	count := 0
	for _, c := range containers {
		svc := c.Labels["com.docker.compose.service"]
		if project == "" || c.Labels["com.docker.compose.project"] != project || svc == "" || (service != "" && svc != service) || isComposeOneOff(c.Labels) {
			continue
		}
		if DeploymentOwned(c.Labels) {
			return p, ErrDeploymentOwned
		}
		count++
		if count > 128 {
			return p, ErrComposeScopeLimit
		}
		if decoded, err := hex.DecodeString(c.ID); err != nil || len(decoded) != 32 {
			return p, fmt.Errorf("invalid full container ID for service %q", svc)
		}
		name := c.ID
		if len(c.Names) > 0 {
			name = strings.TrimPrefix(c.Names[0], "/")
		}
		target := ComposeTarget{ID: c.ID, Name: name, Service: svc, State: c.State, Status: "ready"}
		switch c.State {
		case "running":
			if action == "start" {
				target.Status = "skipped"
				target.Detail = "Already running"
			}
		case "created", "exited":
			if action != "start" {
				target.Status = "skipped"
				target.Detail = "Already stopped"
			}
		default:
			target.Status = "blocked"
			target.Detail = "Container state does not support this operation"
		}
		byService[svc] = append(byService[svc], target)
		deps[svc] = append(deps[svc], composeDependencies(c.Labels["com.docker.compose.depends_on"])...)
	}

	// Order only relationships within the selected scope. Shutdown reverses
	// startup order so dependents finish before their dependencies.
	after := map[string][]string{}
	var names []string
	for name := range byService {
		names = append(names, name)
		for _, dep := range deps[name] {
			if _, ok := byService[dep]; !ok {
				continue
			}
			first, second := dep, name
			if action == "stop" {
				first, second = second, first
			}
			if !slices.Contains(after[second], first) {
				after[second] = append(after[second], first)
			}
		}
	}
	sort.Strings(names)
	for _, name := range names {
		sort.Strings(after[name])
		slices.SortFunc(byService[name], func(a, b ComposeTarget) int { return strings.Compare(a.ID, b.ID) })
	}
	done := map[string]bool{}
	unavailable := map[string]bool{}
	appendService := func(name string, cycle bool) {
		prerequisiteBlocked := slices.ContainsFunc(after[name], func(dep string) bool { return unavailable[dep] })
		for _, target := range byService[name] {
			target.After = after[name]
			if cycle {
				target.Status = "blocked"
				target.Detail = "Dependency cycle prevents reliable ordering"
			}
			if !cycle && prerequisiteBlocked && target.Status == "ready" {
				target.Status = "blocked"
				target.Detail = "A prerequisite service is blocked"
			}
			if target.Status == "blocked" {
				unavailable[name] = true
			}
			p.Targets = append(p.Targets, target)
		}
		done[name] = true
	}
	var ready []string
	waiting := map[string]int{}
	next := map[string][]string{}
	for _, name := range names {
		waiting[name] = len(after[name])
		if waiting[name] == 0 {
			ready = append(ready, name)
		}
		for _, prerequisite := range after[name] {
			next[prerequisite] = append(next[prerequisite], name)
		}
	}
	for len(ready) > 0 {
		var following []string
		for _, name := range ready {
			appendService(name, false)
			for _, dependent := range next[name] {
				waiting[dependent]--
				if waiting[dependent] == 0 {
					following = append(following, dependent)
				}
			}
		}
		sort.Strings(following)
		ready = following
	}
	for _, name := range names {
		if !done[name] {
			appendService(name, true)
		}
	}
	data, err := json.Marshal(p)
	if err != nil {
		return p, err
	}
	p.Revision = fmt.Sprintf("%x", sha256.Sum256(data))
	return p, nil
}

// ApplyComposeTarget checks the previewed identity and state again immediately
// before the Engine call, including targets later in a dependency chain.
func (c *Client) ApplyComposeTarget(ctx context.Context, project, action string, target ComposeTarget) error {
	_, err := c.ApplyComposeTargetWithEvidence(ctx, project, action, target)
	return err
}

func (c *Client) ApplyComposeTargetWithEvidence(ctx context.Context, project, action string, target ComposeTarget) (*model.DockerWorkload, error) {
	inspect, err := c.Inspect(ctx, target.ID)
	if err != nil {
		return nil, errors.New("container is unavailable; refresh the preview")
	}
	labels := inspect.Config.Labels
	if inspect.ID != target.ID || labels["com.docker.compose.project"] != project || labels["com.docker.compose.service"] != target.Service || isComposeOneOff(labels) || inspect.State.Status != target.State {
		return nil, errors.New("container changed since preview; refresh the preview")
	}
	switch action {
	case "start":
		return nil, c.StartContainer(ctx, target.ID)
	case "stop":
		return c.StopContainerWithEvidence(ctx, target.ID, 10)
	case "restart":
		return nil, c.RestartContainer(ctx, target.ID, 10)
	default:
		return nil, errors.New("unknown Compose operation")
	}
}
