package server

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

type autoIntegrationRuntime struct {
	fakeProvider
	ids          []string
	identities   map[string]imageregistry.Identity
	replacements []string
	updated      []string
}

func (p *autoIntegrationRuntime) ProviderFor(model.Connection) (provider.Provider, error) {
	return p, nil
}
func (p *autoIntegrationRuntime) RunningDockerContainerIDs(context.Context) ([]string, error) {
	return append([]string(nil), p.ids...), nil
}
func (p *autoIntegrationRuntime) RegistryImageIdentity(_ context.Context, id string) (imageregistry.Identity, error) {
	return p.identities[id], nil
}
func (p *autoIntegrationRuntime) AutoUpdateIdentity(_ context.Context, id string) (imageregistry.Identity, string, error) {
	return p.identities[id], "fixture", nil
}
func (p *autoIntegrationRuntime) AutoUpdateIdentities(_ context.Context, ids []string) (map[string]dockerapi.AutoUpdateContainer, error) {
	result := make(map[string]dockerapi.AutoUpdateContainer, len(ids))
	for _, id := range ids {
		result[id] = dockerapi.AutoUpdateContainer{Identity: p.identities[id], Name: "fixture"}
	}
	return result, nil
}
func (p *autoIntegrationRuntime) UpdateContainerImage(_ context.Context, id string, target dockerapi.ImageUpdateTarget) (string, error) {
	p.updated = append(p.updated, id)
	next := p.replacements[0]
	p.replacements = p.replacements[1:]
	identity := p.identities[id]
	identity.ConfigID = target.ConfigID
	identity.ObservedID = target.ConfigID
	delete(p.identities, id)
	p.identities[next] = identity
	for i, v := range p.ids {
		if v == id {
			p.ids[i] = next
		}
	}
	return next, nil
}

type autoIntegrationRegistry struct {
	target string
	checks int
}

func (r *autoIntegrationRegistry) Check(_ context.Context, _ string, id imageregistry.Identity) imageregistry.Result {
	r.checks++
	return imageregistry.Result{Status: "update_available", Source: "registry", Reference: id.Reference, ObservedID: id.ObservedID, RunningID: id.ConfigID, RegistryID: r.target, CheckedAt: time.Now().UTC()}
}
func (r *autoIntegrationRegistry) ResolveUpdate(_ context.Context, _ string, id imageregistry.Identity, _, _ string) (string, string, error) {
	return id.Reference, "sha256:" + strings.Repeat("f", 64), nil
}

func TestAutomaticUpdateAuthenticatedSchedulerLifecycle(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	a, b, c, d := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64), strings.Repeat("d", 64)
	old := "sha256:" + strings.Repeat("1", 64)
	identity := imageregistry.Identity{Running: true, Reference: "nginx:latest", ObservedID: old, ConfigID: old, Platform: imageregistry.Platform{OS: "linux", Architecture: "amd64"}}
	engine := &autoIntegrationRuntime{ids: []string{a, b}, identities: map[string]imageregistry.Identity{a: identity, b: identity}, replacements: []string{c, d}}
	registry := &autoIntegrationRegistry{target: "sha256:" + strings.Repeat("2", 64)}
	s.factory = engine
	s.registry = registry
	if err := state.SaveConnection(model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/fixture.sock"}}); err != nil {
		t.Fatal(err)
	}
	h := signedInHandler(t, s)
	now := time.Now().UTC().Add(time.Minute)
	s.runImageCheckSchedules(context.Background(), now)
	if registry.checks != 0 || len(engine.updated) != 0 {
		t.Fatal("disabled default performed work")
	}
	scheduleRequest(t, h, http.MethodPut, `{"enabled":true}`)
	s.runImageCheckSchedules(context.Background(), now)
	if len(engine.updated) != 0 {
		t.Fatal("unenrolled containers were updated")
	}
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, true, a)
	s.runImageCheckSchedules(context.Background(), now.Add(2*time.Hour))
	if len(engine.updated) != 1 || engine.updated[0] != a {
		t.Fatalf("first pass updated %v", engine.updated)
	}
	reopened, err := store.Open(state.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	s.state = reopened
	s.imageSchedules = imageCheckScheduler{}
	if got := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false); len(got.Enrolled) != 1 || got.Enrolled[c].Reference != identity.Reference {
		t.Fatalf("replacement enrollment not persisted: %+v", got)
	}
	registry.target = "sha256:" + strings.Repeat("3", 64)
	s.runImageCheckSchedules(context.Background(), now.Add(4*time.Hour))
	if len(engine.updated) != 2 || engine.updated[1] != c {
		t.Fatalf("second pass updated %v", engine.updated)
	}
	if got := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false); len(got.Enrolled) != 1 || got.Enrolled[d].Reference != identity.Reference {
		t.Fatalf("second replacement not enrolled: %+v", got)
	}
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, false, d)
	s.runImageCheckSchedules(context.Background(), now.Add(6*time.Hour))
	if len(engine.updated) != 2 {
		t.Fatalf("disabled enrollment updated: %v", engine.updated)
	}

	page, err := reopened.ScheduledUpdateHistory(store.ScheduledUpdateHistoryQuery{ConnectionID: "host"})
	if err != nil || len(page.Attempts) != 2 {
		t.Fatalf("expected one attempt per replacement, got %+v, %v", page, err)
	}
	for i, pair := range [][2]string{{c, d}, {a, c}} {
		entry := page.Attempts[i]
		if entry.ContainerID != pair[0] || entry.ReplacementContainerID != pair[1] || entry.Outcome != store.ScheduledUpdateUpdated || entry.PreviousDigestType != "oci_config_digest" || entry.AttemptedDigestType != "oci_config_digest" || entry.FinishedAt == nil {
			t.Fatalf("incorrect replacement history: %+v", entry)
		}
	}
}
