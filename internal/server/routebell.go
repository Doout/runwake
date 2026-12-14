package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

type routebellController struct {
	connection model.Connection
	client     *http.Client
}

func newRoutebellController(config Config) (*routebellController, error) {
	socket, id := strings.TrimSpace(config.RoutebellSocket), strings.TrimSpace(config.RoutebellConnectionID)
	if socket == "" && id == "" {
		return nil, nil
	}
	if !filepath.IsAbs(socket) || id == "" {
		return nil, errors.New("integration with Routebell requires an absolute admin socket path and a saved Docker connection ID")
	}
	connection, exists := config.State.GetConnection(id)
	if !exists || !directDocker(connection) || connection.Docker == nil {
		return nil, errors.New("integration with Routebell requires a saved direct Docker connection")
	}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: 32 << 10,
	}
	return &routebellController{connection, &http.Client{
		Transport:     transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func (c *routebellController) matches(connection model.Connection) bool {
	return c != nil && c.connection.ID == connection.ID && directDocker(connection) &&
		connection.CreatedAt.Equal(c.connection.CreatedAt) && dockerTargetFingerprint(c.connection) == dockerTargetFingerprint(connection)
}

func (c *routebellController) call(ctx context.Context, method, path string, out any) error {
	req, err := http.NewRequestWithContext(ctx, method, "http://routebell"+path, nil)
	if err != nil {
		return err
	}
	response, err := c.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		return errors.New("request declined by the Routebell controller")
	}
	const maxResponse = 2 << 20
	data, err := io.ReadAll(io.LimitReader(response.Body, maxResponse+1))
	if err != nil || len(data) > maxResponse {
		return errors.New("invalid Routebell controller response")
	}
	return json.Unmarshal(data, out)
}

var routebellIdentifier = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$`)

type routebellGroup struct {
	Project string     `json:"project"`
	Group   string     `json:"group"`
	State   string     `json:"state"`
	SleptAt *time.Time `json:"slept_at,omitempty"`
	CanWake bool       `json:"can_wake"`
}

type routebellSnapshot struct {
	Name    string     `json:"name"`
	State   string     `json:"state"`
	Project string     `json:"project"`
	Members []string   `json:"members"`
	SleptAt *time.Time `json:"slept_at"`
	CanWake bool       `json:"can_wake"`
}

type routebellStatus struct {
	Configured bool             `json:"configured"`
	Groups     []routebellGroup `json:"groups"`
}

type routebellScope struct {
	project string
	members []string
	invalid bool
}

func routebellScopes(containers []dockerapi.ContainerSummary) map[string]*routebellScope {
	scopes := map[string]*routebellScope{}
	for _, container := range containers {
		labels := container.Labels
		if oneoff := labels["com.docker.compose.oneoff"]; oneoff != "" && !strings.EqualFold(oneoff, "false") && oneoff != "0" {
			continue
		}
		project, service := labels["com.docker.compose.project"], labels["com.docker.compose.service"]
		if !routebellIdentifier.MatchString(project) {
			continue
		}
		scope := scopes[project]
		if scope == nil {
			scope = &routebellScope{project: project}
			scopes[project] = scope
		}
		if dockerapi.DeploymentOwned(labels) || !routebellIdentifier.MatchString(service) || len(scope.members) >= 128 || slices.Contains(scope.members, service) {
			scope.invalid = true
			continue
		}
		scope.members = append(scope.members, service)
	}
	return scopes
}

func (scope *routebellScope) group(name string, snap routebellSnapshot, manage bool) (routebellGroup, bool) {
	if scope == nil || scope.invalid || !routebellIdentifier.MatchString(name) || snap.Name != name || !slices.Contains([]string{"asleep", "starting", "awake", "stopping", "maintenance"}, snap.State) {
		return routebellGroup{}, false
	}
	sort.Strings(scope.members)
	sort.Strings(snap.Members)
	if scope.project != snap.Project || !slices.Equal(scope.members, snap.Members) || len(scope.members) == 0 {
		return routebellGroup{}, false
	}
	group := routebellGroup{Group: name, Project: scope.project, State: snap.State, CanWake: manage && snap.CanWake && snap.State == "asleep"}
	if snap.State == "asleep" {
		group.SleptAt = snap.SleptAt
	}
	return group, true
}

func (s *Server) handleRoutebell(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	connection, exists := s.state.GetConnection(r.PathValue("id"))
	if !exists {
		writeError(w, 404, "connection not found")
		return
	}
	wake := r.Method == http.MethodPost
	if wake && !connection.CanManageDocker() {
		writeError(w, 403, "Wake requires Manage access on a direct Docker connection")
		return
	}
	status := routebellStatus{Configured: s.routebell.matches(connection), Groups: []routebellGroup{}}
	if !status.Configured {
		if wake {
			writeError(w, 409, "Routebell is not configured for this Docker connection")
			return
		}
		writeJSON(w, 200, status)
		return
	}
	var target struct {
		Project string `json:"project"`
		Group   string `json:"group"`
	}
	if wake {
		if !decodeJSON(w, r, 2048, &target) {
			return
		}
		if !routebellIdentifier.MatchString(target.Group) || !routebellIdentifier.MatchString(target.Project) {
			writeError(w, 400, "A valid Compose project and Routebell group are required")
			return
		}
		release, ok := s.lockDockerMutation(w, connection, true)
		if !ok {
			return
		}
		defer release()
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	runtime, err := s.factory.ProviderFor(connection)
	inventory, ok := runtime.(provider.RoutebellInventory)
	if err != nil || !ok {
		writeError(w, 502, "Docker membership is unavailable")
		return
	}
	containers, err := inventory.RoutebellContainers(ctx)
	if err != nil {
		writeError(w, 502, "Docker membership is unavailable")
		return
	}
	scopes := routebellScopes(containers)
	var report struct {
		Groups map[string]routebellSnapshot `json:"groups"`
	}
	err = s.routebell.call(ctx, http.MethodGet, "/status", &report)
	if err != nil || report.Groups == nil {
		writeError(w, 502, "Routebell status is unavailable")
		return
	}
	// Each displayed group represents an entire Compose project. Multiple controller
	// groups on a project cannot be safely represented by a single project action.
	claimed := map[string]bool{}
	for _, snap := range report.Groups {
		if scope := scopes[snap.Project]; scope != nil && claimed[snap.Project] {
			scope.invalid = true
		}
		claimed[snap.Project] = true
	}
	if !wake {
		for name, snapshot := range report.Groups {
			if group, ok := scopes[snapshot.Project].group(name, snapshot, connection.CanManageDocker()); ok {
				status.Groups = append(status.Groups, group)
			}
		}
		sort.Slice(status.Groups, func(i, j int) bool { return status.Groups[i].Group < status.Groups[j].Group })
		writeJSON(w, 200, status)
		return
	}
	snapshot := report.Groups[target.Group]
	scope := scopes[target.Project]
	group, valid := scope.group(target.Group, snapshot, true)
	if !valid || group.Project != target.Project {
		writeError(w, 409, "Routebell group membership could not be verified")
		return
	}
	// The controller can report awake while only one routed member is ready.
	// Retry through its idempotent whole-group operation to confirm every member.
	if !snapshot.CanWake || group.State == "maintenance" {
		writeError(w, 409, "Routebell cannot wake this group in its current state")
		return
	}
	current, found := s.state.GetConnection(connection.ID)
	if !found || !s.routebell.matches(current) || !current.CanManageDocker() {
		writeError(w, 403, "Manage access or the Docker target changed")
		return
	}
	wakeCtx, end := context.WithTimeout(r.Context(), 3*time.Minute)
	defer end()
	var result routebellSnapshot
	err = s.routebell.call(wakeCtx, http.MethodPost, "/wake/"+group.Group, &result)
	s.invalidateDockerRuntime(connection.ID)
	if err != nil {
		writeError(w, 502, "Routebell did not confirm the wake request. Refresh group status.")
		return
	}
	confirmed, valid := scope.group(group.Group, result, true)
	if !valid || confirmed.State != "awake" {
		writeError(w, 502, "Routebell did not confirm that the group is awake")
		return
	}
	writeJSON(w, 200, confirmed)
}
