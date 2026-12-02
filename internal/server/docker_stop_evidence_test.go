package server

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

func TestDockerStopEvidenceMatchesLifecycleAndTarget(t *testing.T) {
	_, state, _, _ := newTestServer(t, "")
	c := model.Connection{ID: "stops", Kind: model.ConnectionDocker, Mode: model.ModeDirect, Docker: &model.DockerConnection{Endpoint: "http://one"}}
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	c, _ = state.GetConnection(c.ID)
	start := time.Date(2026, 1, 1, 1, 0, 0, 0, time.UTC)
	finish := start.Add(time.Minute)
	if _, err := state.DockerStops(c, func(m map[string]store.DockerStop) { m["id"] = store.DockerStop{StartedAt: start, FinishedAt: finish} }); err != nil {
		t.Fatal(err)
	}
	test := func(d model.DockerWorkload, id, want string) {
		t.Helper()
		w := model.Workload{UID: id, Docker: &d}
		stops, _ := state.DockerStops(c, nil)
		annotateDockerStop(stops, &w)
		if w.Docker.StopReason != want {
			t.Fatalf("reason=%q want %q", w.Docker.StopReason, want)
		}
	}
	d := model.DockerWorkload{State: "exited", StartedAt: &start, FinishedAt: &finish}
	reopened, err := store.Open(state.Dir(), state.Settings())
	if err != nil {
		t.Fatal(err)
	}
	records, err := reopened.DockerStops(c, nil)
	if err != nil || len(records) != 1 {
		t.Fatalf("reopened records=%v err=%v", records, err)
	}
	test(d, "id", "runwake")
	test(d, "other", "")
	other := finish.Add(time.Second)
	d.FinishedAt = &other
	test(d, "id", "")
	d.FinishedAt = &finish
	d.State = "running"
	test(d, "id", "")
	d.State = "exited"
	d.OOMKilled = true
	test(d, "id", "")
	c.Docker.Endpoint = "http://two"
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	c, _ = state.GetConnection(c.ID)
	d.OOMKilled = false
	test(d, "id", "")
	c.Docker.Endpoint = "http://one"
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	c, _ = state.GetConnection(c.ID)
	test(d, "id", "")
}

func TestComposeStopRecordsEvidenceWithoutRestartPolicy(t *testing.T) {
	const id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	running := true
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/version":
			_, _ = fmt.Fprint(w, `{"ApiVersion":"1.55"}`)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/json"):
			status := "running"
			finish := "0001-01-01T00:00:00Z"
			if !running {
				status = "exited"
				finish = "2026-01-01T00:01:00Z"
			}
			_, _ = fmt.Fprintf(w, `{"Id":%q,"Config":{"Labels":{"com.docker.compose.project":"project","com.docker.compose.service":"worker"}},"HostConfig":{"RestartPolicy":{"Name":"no"}},"State":{"Status":%q,"Running":%t,"StartedAt":"2026-01-01T00:00:00Z","FinishedAt":%q}}`, id, status, running, finish)
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/stop"):
			running = false
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer engine.Close()
	s, state, _, _ := newTestServer(t, "")
	c := model.Connection{ID: "compose", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: engine.URL}}
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	c, _ = state.GetConnection(c.ID)
	p, err := (&provider.DirectFactory{}).ProviderFor(c)
	if err != nil {
		t.Fatal(err)
	}
	recorder := composeStopRecorder{DockerComposeController: p.(provider.DockerComposeController), server: s, connection: c}
	target := dockerapi.ComposeTarget{ID: id, Service: "worker", State: "running"}
	if applyErr := recorder.ApplyComposeTarget(context.Background(), "project", "stop", target); applyErr != nil {
		t.Fatal(applyErr)
	}
	records, err := state.DockerStops(c, nil)
	if err != nil || len(records) != 1 {
		t.Fatalf("records=%v err=%v", records, err)
	}
}
