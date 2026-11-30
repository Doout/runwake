package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

type scheduleProvider struct {
	*fakeProvider
	identity     imageregistry.Identity
	inventoryErr error
}

func (p *scheduleProvider) RunningDockerContainerIDs(context.Context) ([]string, error) {
	return []string{strings.Repeat("a", 64)}, p.inventoryErr
}
func (p *scheduleProvider) RegistryImageIdentity(_ context.Context, _ string) (imageregistry.Identity, error) {
	return p.identity, nil
}

type scheduleFactory struct{ p *scheduleProvider }

func (f scheduleFactory) ProviderFor(model.Connection) (provider.Provider, error) { return f.p, nil }

type scheduleChecker struct {
	mu    sync.Mutex
	calls int
}

func (c *scheduleChecker) Check(_ context.Context, _ string, id imageregistry.Identity) imageregistry.Result {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls++
	return imageregistry.Result{Status: "update_available", Source: "registry", Reference: id.Reference, ObservedID: id.ObservedID, CheckedAt: time.Now().UTC()}
}
func (c *scheduleChecker) count() int { c.mu.Lock(); defer c.mu.Unlock(); return c.calls }

type scheduleTestResponse struct {
	Error         string                          `json:"error"`
	Enabled       bool                            `json:"enabled"`
	Running       bool                            `json:"running"`
	LastCheckedAt *time.Time                      `json:"last_checked_at"`
	NextCheckAt   *time.Time                      `json:"next_check_at"`
	Results       map[string]imageregistry.Result `json:"results"`
}

func scheduleRequest(t *testing.T, h http.Handler, method, body string) scheduleTestResponse {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(method, "/api/v1/connections/host/docker/image-check-schedule", strings.NewReader(body)))
	if w.Code != http.StatusOK {
		t.Fatalf("%s schedule: %d %s", method, w.Code, w.Body)
	}
	var out scheduleTestResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestImageCheckScheduleOptInPersistenceAndCadence(t *testing.T) {
	s, state, _, base := newTestServer(t, "")
	id := strings.Repeat("a", 64)
	base.workloads = []model.Workload{{UID: id, Platform: "docker", Images: []string{"nginx:latest"}, Docker: &model.DockerWorkload{State: "running", ImageID: "sha256:abc"}}}
	p := &scheduleProvider{fakeProvider: base, identity: imageregistry.Identity{Running: true, Reference: "nginx:latest", ObservedID: "sha256:abc"}}
	s.factory = scheduleFactory{p: p}
	checker := &scheduleChecker{}
	s.registry = checker
	if err := state.SaveConnection(model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, Docker: &model.DockerConnection{Endpoint: "http://example.invalid"}}); err != nil {
		t.Fatal(err)
	}
	path := "/api/v1/connections/host/docker/image-check-schedule"
	for _, method := range []string{http.MethodGet, http.MethodPut} {
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(`{"enabled":true}`)))
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated %s: %d", method, w.Code)
		}
	}
	h := signedInHandler(t, s)
	initial := scheduleRequest(t, h, http.MethodGet, "")
	if initial.Enabled || initial.Running {
		t.Fatalf("enabled by default: %+v", initial)
	}
	now := time.Now().UTC().Add(time.Minute)
	s.runImageCheckSchedules(context.Background(), now)
	if checker.count() != 0 {
		t.Fatal("disabled schedule contacted registry")
	}
	scheduleRequest(t, h, http.MethodPut, `{"enabled":true}`)
	s.runImageCheckSchedules(context.Background(), now)
	got := scheduleRequest(t, h, http.MethodGet, "")
	if !got.Enabled || got.Running || got.LastCheckedAt == nil || got.NextCheckAt == nil || got.Results[id].Reference != "nginx:latest" || checker.count() != 1 {
		t.Fatalf("schedule result: %+v calls=%d", got, checker.count())
	}
	s.runImageCheckSchedules(context.Background(), now.Add(30*time.Minute))
	if checker.count() != 1 {
		t.Fatal("ran before hourly deadline")
	}
	s.runImageCheckSchedules(context.Background(), now.Add(2*time.Hour))
	if checker.count() != 2 {
		t.Fatal("overdue schedule did not run")
	}
	reopened, err := store.Open(state.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	s.state = reopened
	s.imageSchedules = imageCheckScheduler{}
	persisted := scheduleRequest(t, h, http.MethodGet, "")
	if !persisted.Enabled || persisted.LastCheckedAt == nil || persisted.Results[id].Reference != "nginx:latest" {
		t.Fatalf("restart lost observation: %+v", persisted)
	}
	scheduleRequest(t, h, http.MethodPut, `{"enabled":false}`)
	s.runImageCheckSchedules(context.Background(), now.Add(4*time.Hour))
	if checker.count() != 2 {
		t.Fatal("disabled schedule ran")
	}
	if len(base.restarted) != 0 || len(base.removed) != 0 || len(base.projects) != 0 || len(base.applied) != 0 || len(base.deleted) != 0 {
		t.Fatal("schedule changed container runtime")
	}
}

// A real scheduler loop must start overdue work without an HTTP client and
// cancel it on shutdown. A simultaneous tick must not duplicate that work.
type blockingScheduleChecker struct {
	started chan struct{}
	calls   int
	mu      sync.Mutex
}

func (c *blockingScheduleChecker) Check(ctx context.Context, _ string, _ imageregistry.Identity) imageregistry.Result {
	c.mu.Lock()
	c.calls++
	if c.calls == 1 {
		close(c.started)
	}
	c.mu.Unlock()
	<-ctx.Done()
	return imageregistry.Result{}
}
func TestImageCheckScheduleLoopShutdownAndOverlap(t *testing.T) {
	s, state, _, base := newTestServer(t, "")
	s.factory = scheduleFactory{p: &scheduleProvider{fakeProvider: base, identity: imageregistry.Identity{Running: true, Reference: "nginx:latest", ObservedID: "sha256:abc"}}}
	checker := &blockingScheduleChecker{started: make(chan struct{})}
	s.registry = checker
	if err := state.SaveConnection(model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, Docker: &model.DockerConnection{Endpoint: "http://example.invalid"}}); err != nil {
		t.Fatal(err)
	}
	h := signedInHandler(t, s)
	scheduleRequest(t, h, http.MethodPut, `{"enabled":true}`)
	s.imageSchedules.mu.Lock()
	past := time.Now().Add(-time.Minute)
	s.imageSchedules.connections["host"].state.NextCheckAt = &past
	s.imageSchedules.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); s.RunImageCheckSchedules(ctx, "") }()
	select {
	case <-checker.started:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("background loop did not run overdue check")
	}
	s.runImageCheckSchedules(context.Background(), time.Now().Add(2*time.Hour))
	checker.mu.Lock()
	calls := checker.calls
	checker.mu.Unlock()
	if calls != 1 {
		cancel()
		t.Fatalf("overlapping checks: %d", calls)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("scheduler failed to stop")
	}
	got := scheduleRequest(t, h, http.MethodGet, "")
	if got.Running || got.LastCheckedAt != nil || len(got.Results) != 0 {
		t.Fatalf("canceled run published results: %+v", got)
	}
}

func TestImageCheckScheduleRespectsCapacityAndCanceledIdentity(t *testing.T) {
	s, state, _, base := newTestServer(t, "")
	p := &scheduleProvider{fakeProvider: base, identity: imageregistry.Identity{Running: true, Reference: "nginx:latest", ObservedID: "sha256:abc"}}
	s.factory = scheduleFactory{p: p}
	checker := &scheduleChecker{}
	s.registry = checker
	if err := state.SaveConnection(model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, Docker: &model.DockerConnection{Endpoint: "http://example.invalid"}}); err != nil {
		t.Fatal(err)
	}
	h := signedInHandler(t, s)
	scheduleRequest(t, h, http.MethodPut, `{"enabled":true}`)
	for range cap(s.registryChecks) {
		s.registryChecks <- struct{}{}
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); s.runImageCheckSchedules(ctx, time.Now().Add(time.Minute)) }()
	// Cancel while capacity is unavailable; no external registry call may bypass it.
	cancel()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("capacity wait ignored cancellation")
	}
	if checker.count() != 0 {
		t.Fatal("scheduler bypassed registry capacity")
	}
	for range cap(s.registryChecks) {
		<-s.registryChecks
	}
	p.identity.Running = false
	s.runImageCheckSchedules(context.Background(), time.Now().Add(time.Minute))
	if checker.count() != 0 {
		t.Fatal("checked a container that stopped before inspection")
	}
	got := scheduleRequest(t, h, http.MethodGet, "")
	if len(got.Results) != 0 {
		t.Fatalf("published stopped container: %+v", got)
	}
}

func TestImageCheckScheduleWithDockerEngine(t *testing.T) {
	id := strings.Repeat("a", 64)
	stopped := strings.Repeat("b", 64)
	digest := "sha256:" + strings.Repeat("c", 64)
	var mu sync.Mutex
	var requests []string
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		requests = append(requests, r.Method+" "+r.URL.Path)
		mu.Unlock()
		if r.Method != http.MethodGet {
			t.Errorf("unexpected Docker mutation: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch {
		case r.URL.Path == "/version":
			_, _ = w.Write([]byte(`{"ApiVersion":"1.55"}`))
		case strings.HasSuffix(r.URL.Path, "/containers/json"):
			_, _ = fmt.Fprintf(w, `[{"Id":%q,"State":"running"},{"Id":%q,"State":"exited"}]`, id, stopped)
		case strings.HasSuffix(r.URL.Path, "/containers/"+id+"/json"):
			_, _ = fmt.Fprintf(w, `{"Id":%q,"Image":%q,"Config":{"Image":"nginx:latest"},"State":{"Running":true},"ImageManifestDescriptor":{"digest":%q,"platform":{"os":"linux","architecture":"amd64"}}}`, id, digest, digest)
		default:
			t.Errorf("unexpected Docker request: %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer engine.Close()
	s, state, _, _ := newTestServer(t, "")
	s.factory = &provider.DirectFactory{}
	checker := &scheduleChecker{}
	s.registry = checker
	if err := state.SaveConnection(model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, Docker: &model.DockerConnection{Endpoint: engine.URL}}); err != nil {
		t.Fatal(err)
	}
	h := signedInHandler(t, s)
	scheduleRequest(t, h, http.MethodPut, `{"enabled":true}`)
	s.runImageCheckSchedules(context.Background(), time.Now().Add(time.Minute))
	got := scheduleRequest(t, h, http.MethodGet, "")
	if checker.count() != 1 || got.Results[id].ObservedID != digest || len(got.Results) != 1 {
		t.Fatalf("engine result: %+v calls=%d", got, checker.count())
	}
	mu.Lock()
	defer mu.Unlock()
	for _, request := range requests {
		if strings.Contains(request, stopped) {
			t.Fatalf("inspected stopped container: %s", request)
		}
	}
}

func TestImageCheckScheduleFailureAndRetarget(t *testing.T) {
	s, state, _, base := newTestServer(t, "")
	p := &scheduleProvider{fakeProvider: base, identity: imageregistry.Identity{Running: true, Reference: "nginx:latest", ObservedID: "sha256:abc"}}
	s.factory = scheduleFactory{p: p}
	s.registry = &scheduleChecker{}
	c := model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, Docker: &model.DockerConnection{Endpoint: "http://first.invalid"}}
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	h := signedInHandler(t, s)
	scheduleRequest(t, h, http.MethodPut, `{"enabled":true}`)
	s.runImageCheckSchedules(context.Background(), time.Now().Add(time.Minute))
	p.inventoryErr = errors.New("engine unavailable")
	s.runImageCheckSchedules(context.Background(), time.Now().Add(2*time.Hour))
	got := scheduleRequest(t, h, http.MethodGet, "")
	if len(got.Results) != 1 || got.Error == "" {
		t.Fatalf("inventory failure lost previous observation: %+v", got)
	}
	c, _ = state.GetConnection("host")
	c.Docker.Endpoint = "http://second.invalid"
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	got = scheduleRequest(t, h, http.MethodGet, "")
	if got.Enabled || len(got.Results) != 0 {
		t.Fatalf("retarget retained previous opt-in: %+v", got)
	}
	reopened, err := store.Open(state.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	s.state = reopened
	s.imageSchedules = imageCheckScheduler{}
	got = scheduleRequest(t, h, http.MethodGet, "")
	if got.Enabled || len(got.Results) != 0 {
		t.Fatalf("retarget reset did not persist: %+v", got)
	}
}
