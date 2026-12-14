package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func TestManagedDeploymentMutationGuards(t *testing.T) {
	active := strings.Repeat("a", 64)
	retained := strings.Repeat("b", 64)
	pending := strings.Repeat("c", 64)
	digest := "sha256:" + active
	// Any Docker request here would mean the guard ran after contacting the engine.
	var calls atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		http.Error(w, "unexpected engine call", http.StatusInternalServerError)
	}))
	defer engine.Close()
	s, state, _, _ := newTestServer(t, "")
	s.factory = &provider.DirectFactory{}
	c := model.Connection{ID: "primary", Name: "Primary", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: engine.URL}}
	for _, id := range []string{"alias", "primary", "old", "target", "volume"} {
		c.ID = id
		if err := state.SaveConnection(c); err != nil {
			t.Fatal(err)
		}
	}
	c.ID = "primary"
	placement := func(connection, id string) model.DeploymentPlacement {
		return model.DeploymentPlacement{ConnectionID: connection, Instance: model.DeploymentInstance{ContainerID: id}}
	}
	target := placement("target", pending)
	d := model.Deployment{ID: "app", Status: "running", Placement: placement("primary", active), Pending: &target,
		Retained: []model.DeploymentPlacement{placement("old", retained), placement("volume", "")}}
	if err := state.SaveDeployment(d, nil); err != nil {
		t.Fatal(err)
	}
	handler := signedInHandler(t, s)
	do := func(method, path, body string, want int) {
		t.Helper()
		resp := httptest.NewRecorder()
		handler.ServeHTTP(resp, httptest.NewRequest(method, "/api/v1/connections/"+path, strings.NewReader(body)))
		if resp.Code != want {
			t.Fatalf("%s %s: status %d, want %d: %s", method, path, resp.Code, want, resp.Body.String())
		}
	}
	for _, test := range []struct{ method, path, body string }{
		{http.MethodPost, retained + "/start", ""},
		{http.MethodPost, active + "/stop", ""},
		{http.MethodPost, pending[:12] + "/restart", ""},
		{http.MethodDelete, active[:12] + "?force=true", ""},
		{http.MethodPost, active + "/update", fmt.Sprintf(`{"confirmed":true,"reference":"alpine","target_tag":"latest","observed_image_id":%q,"target_image_id":%q}`, digest, digest)},
	} {
		do(test.method, "alias/docker/containers/"+test.path, test.body, http.StatusConflict)
	}
	do(http.MethodPut, "alias/docker/auto-updates", fmt.Sprintf(`{"enabled":true,"container_ids":[%q]}`, retained), http.StatusConflict)
	if err := s.applyScheduledImageUpdate(context.Background(), c, nil, active, imageregistry.Result{}); err != nil {
		t.Fatalf("scheduler: %v", err)
	}
	if calls.Load() != 0 {
		t.Fatalf("guard contacted engine %d times", calls.Load())
	}
	for _, id := range []string{"primary", "old", "target", "volume"} {
		do(http.MethodDelete, id, "", http.StatusConflict)
	}
	release, ok := s.lockDeploymentMutation(httptest.NewRecorder(), c)
	if !ok {
		t.Fatal("could not reserve deployment")
	}
	edit := `{"name":"Primary","access_mode":"read_only"}`
	do(http.MethodPatch, "primary", edit, http.StatusLocked)
	do(http.MethodDelete, "primary", "", http.StatusLocked)
	release()
	do(http.MethodPatch, "primary", edit, http.StatusOK)
	do(http.MethodDelete, "alias", "", http.StatusNoContent)
	d.Status = "retired"
	if err := state.SaveDeployment(d, nil); err != nil {
		t.Fatal(err)
	}
	do(http.MethodDelete, "primary", "", http.StatusNoContent)
	do(http.MethodDelete, "volume", "", http.StatusNoContent)
}

func TestInterruptedPreparationChecksLiveOwnership(t *testing.T) {
	managed, ordinary := strings.Repeat("a", 64), strings.Repeat("b", 64)
	var restarted atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/version":
			_, _ = fmt.Fprint(w, `{"ApiVersion":"1.55"}`)
		case strings.HasSuffix(r.URL.Path, managed[:12]+"/json") || strings.HasSuffix(r.URL.Path, managed+"/json"):
			_, _ = fmt.Fprintf(w, `{"Id":%q,"Config":{"Labels":{"io.runwake.deployment":"app","io.runwake.placement":"placement"}}}`, managed)
		case strings.HasSuffix(r.URL.Path, ordinary+"/json"):
			_, _ = fmt.Fprintf(w, `{"Id":%q,"Config":{"Labels":{}}}`, ordinary)
		case strings.HasSuffix(r.URL.Path, ordinary+"/restart"):
			restarted.Add(1)
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer engine.Close()
	s, state, _, _ := newTestServer(t, "")
	s.factory = &provider.DirectFactory{}
	conn := model.Connection{ID: "alias", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: engine.URL}}
	if err := state.SaveConnection(conn); err != nil {
		t.Fatal(err)
	}
	if err := state.SaveDeployment(model.Deployment{ID: "app", Placement: model.DeploymentPlacement{ConnectionID: "primary"}, Status: "interrupted"}, nil); err != nil {
		t.Fatal(err)
	}
	handler := signedInHandler(t, s)
	for path, want := range map[string]int{
		managed[:12] + "/restart": http.StatusConflict, managed + "/start": http.StatusConflict, managed + "/stop": http.StatusConflict, ordinary + "/restart": http.StatusOK,
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v1/connections/alias/docker/containers/"+path, nil))
		if w.Code != want {
			t.Fatalf("%s: %d, %s", path, w.Code, w.Body.String())
		}
	}
	if restarted.Load() != 1 {
		t.Fatal("ordinary container did not restart")
	}
}

func TestManagedDeploymentProjectGuards(t *testing.T) {
	managed, ordinary := strings.Repeat("a", 64), strings.Repeat("b", 64)
	members := []dockerapi.ContainerSummary{
		{ID: ordinary, State: "running", Labels: map[string]string{"com.docker.compose.project": "site", "com.docker.compose.service": "worker"}},
		{ID: managed, State: "running", Labels: map[string]string{"com.docker.compose.project": "site", "com.docker.compose.service": "db", "io.runwake.deployment": "app", "io.runwake.placement": "placement"}},
	}
	if !routebellScopes(members)["site"].invalid {
		t.Fatal("offered Routebell wake for managed project")
	}
	var mutations atomic.Int32
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/version":
			_, _ = fmt.Fprint(w, `{"ApiVersion":"1.55"}`)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/containers/json"):
			_ = json.NewEncoder(w).Encode(members)
		default:
			mutations.Add(1)
			http.Error(w, "unexpected Docker operation", http.StatusInternalServerError)
		}
	}))
	defer engine.Close()
	s, state, _, _ := newTestServer(t, "")
	s.factory = &provider.DirectFactory{}
	if err := state.SaveConnection(model.Connection{ID: "direct", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: engine.URL}}); err != nil {
		t.Fatal(err)
	}
	handler := signedInHandler(t, s)
	for operation, body := range map[string]string{
		"restart": `{"project":"site"}`,
		"apply":   `{"project":"site","action":"restart","revision":"saved"}`,
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v1/connections/direct/docker/compose/"+operation, strings.NewReader(body)))
		if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "deployment") {
			t.Fatalf("%s: %d %s", operation, w.Code, w.Body.String())
		}
	}
	if mutations.Load() != 0 {
		t.Fatal("partially applied Compose operation")
	}
}
