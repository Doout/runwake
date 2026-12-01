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
	"github.com/Doout/runwake/internal/store"
)

func TestMaintenanceWindowBetweenHourlyChecks(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	if err := state.SaveConnection(model.Connection{ID: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage}); err != nil {
		t.Fatal(err)
	}
	conn, _ := state.GetConnection("host")
	a, b, c := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64)
	old := "sha256:" + strings.Repeat("1", 64)
	live := imageregistry.Identity{Running: true, Reference: "nginx:stable", ObservedID: old, ConfigID: old}
	other := live
	other.Reference = "redis:latest"
	engine := &autoIntegrationRuntime{ids: []string{a, b}, identities: map[string]imageregistry.Identity{a: live, b: other}, replacements: []string{c}}
	registry := &autoIntegrationRegistry{target: "sha256:" + strings.Repeat("2", 64)}
	s.factory, s.registry = engine, registry
	h := signedInHandler(t, s)
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, true, a)
	scheduleRequest(t, h, http.MethodPut, `{"enabled":true}`)
	window := model.AutoUpdateWindow{Start: "08:15", End: "08:20", Timezone: "UTC"}
	if err := state.SetAutoUpdateWindow(conn, &window); err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Truncate(24 * time.Hour).Add(56 * time.Hour)
	now := base
	s.updateNow = func() time.Time { return now }
	run := func(elapsed time.Duration) {
		now = base.Add(elapsed)
		s.runImageCheckSchedules(context.Background(), now)
	}
	run(0)
	if registry.checks != 2 || len(engine.updated) != 0 {
		t.Fatalf("closed hourly pass: %d checks, updates %v", registry.checks, engine.updated)
	}
	release, ok := s.tryDockerMutation(conn, false)
	if !ok {
		t.Fatal("lock busy")
	}
	run(15 * time.Minute)
	if registry.checks != 2 {
		t.Fatal("busy endpoint consumed window")
	}
	release()
	run(15*time.Minute + 5*time.Second)
	if registry.checks != 3 || len(engine.updated) != 1 || engine.updated[0] != a {
		t.Fatalf("opening should check and update only enrolled workload: %d, %v", registry.checks, engine.updated)
	}
	schedule, _, err := state.ReadImageCheckSchedule(conn.ID)
	if err != nil || !schedule.NextCheckAt.Equal(base.Add(time.Hour)) || !schedule.LastCheckedAt.Equal(base) || len(schedule.Results) != 2 {
		t.Fatalf("opening changed hourly inventory/cadence: %+v %v", schedule, err)
	}
	reopened, err := store.Open(state.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	s.state = reopened
	s.imageSchedules = imageCheckScheduler{}
	run(16 * time.Minute)
	if registry.checks != 3 {
		t.Fatal("restart repeated opening scan")
	}
	window.Start, window.End = "08:30", "08:35"
	if err := s.state.SetAutoUpdateWindow(conn, &window); err != nil {
		t.Fatal(err)
	}
	s.invalidateScheduledWindow(conn.ID)
	engine.replacements = []string{strings.Repeat("d", 64)}
	run(30 * time.Minute)
	if registry.checks != 4 || len(engine.updated) != 2 {
		t.Fatal("same-day window edit missed new opening")
	}
	run(time.Hour)
	if registry.checks != 6 || len(engine.updated) != 2 {
		t.Fatal("closed window suppressed hourly discovery or allowed replacement")
	}
}

type windowStagingRuntime struct {
	schedulerVerificationRuntime
	stage func()
}

func (p *windowStagingRuntime) UpdateContainerImage(_ context.Context, _ string, target dockerapi.ImageUpdateTarget) (string, error) {
	p.stage()
	return "", target.BeforeStop()
}

func TestWindowClosureDuringStagingIsDeferred(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	if err := state.SaveConnection(model.Connection{ID: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage}); err != nil {
		t.Fatal(err)
	}
	c, _ := state.GetConnection("host")
	id := strings.Repeat("a", 64)
	engine := &windowStagingRuntime{}
	old := "sha256:" + strings.Repeat("1", 64)
	engine.live = imageregistry.Identity{Running: true, Reference: "nginx:stable", ObservedID: old}
	s.registry = &manualPolicyResolver{}
	now := time.Date(2030, 1, 2, 10, 30, 0, 0, time.UTC)
	s.updateNow = func() time.Time { return now }
	window := model.AutoUpdateWindow{Start: "10:00", End: "11:00", Timezone: "UTC"}
	if err := state.SetAutoUpdateWindow(c, &window); err != nil {
		t.Fatal(err)
	}
	engine.stage = func() { now = now.Add(30 * time.Minute) }
	_, err := state.AutoUpdateEnrollments(c, func(m map[string]store.AutoUpdateEnrollment) error {
		m[id] = store.AutoUpdateEnrollment{Reference: engine.live.Reference}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	finding := imageregistry.Result{Reference: engine.live.Reference, ObservedID: old, RegistryID: "sha256:" + strings.Repeat("2", 64)}
	if err := s.applyScheduledImageUpdate(context.Background(), c, engine, id, finding); err != nil {
		t.Fatal(err)
	}
	page, err := state.ScheduledUpdateHistory(store.ScheduledUpdateHistoryQuery{ConnectionID: c.ID})
	if err != nil || len(page.Attempts) != 1 || page.Attempts[0].Outcome != store.ScheduledUpdateDeferred || !strings.Contains(page.Attempts[0].Detail, "original container") {
		t.Fatalf("unexpected deferred attempt: %+v, %v", page, err)
	}
	page, err = state.ScheduledUpdateHistory(store.ScheduledUpdateHistoryQuery{ConnectionID: c.ID, FailuresOnly: true})
	if err != nil || len(page.Attempts) != 0 {
		t.Fatalf("deferred attempt counted as failure: %+v, %v", page, err)
	}
}
