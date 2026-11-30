package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

type composeExecutionFixture struct{ actions []string }

func (*composeExecutionFixture) ComposePlan(context.Context, string, string, string) (dockerapi.ComposePlan, error) {
	panic("unexpected preview")
}
func (f *composeExecutionFixture) ApplyComposeTarget(_ context.Context, _, _ string, t dockerapi.ComposeTarget) error {
	f.actions = append(f.actions, t.ID)
	if t.ID == "db-2" {
		return errors.New("fixture failure")
	}
	return nil
}

func TestComposeFailureBlocksDependentsAndContinuesIndependentServices(t *testing.T) {
	target := func(id, service string, after ...string) dockerapi.ComposeTarget {
		return dockerapi.ComposeTarget{ID: id, Service: service, After: after, Status: "ready"}
	}
	p := dockerapi.ComposePlan{Action: "start", Project: "p", Targets: []dockerapi.ComposeTarget{target("db-1", "db"), target("db-2", "db"), target("api", "api", "db"), target("worker", "worker", "api"), target("independent", "independent")}}
	f := &composeExecutionFixture{}
	runComposeOperation(context.Background(), f, &p, func() bool { return true })
	if p.Status != "partial" || len(f.actions) != 3 || f.actions[2] != "independent" || p.Targets[1].Status != "failed" || p.Targets[2].Status != "blocked" || p.Targets[3].Status != "blocked" {
		t.Fatalf("result: %#v calls: %v", p, f.actions)
	}
	p.Targets = []dockerapi.ComposeTarget{target("revoked", "only")}
	f.actions = nil
	runComposeOperation(context.Background(), f, &p, func() bool { return false })
	if len(f.actions) != 0 || p.Status != "blocked" {
		t.Fatalf("revoked: %#v", p)
	}
}

func TestComposeApplyChecksLiveTargetsAndScope(t *testing.T) {
	id := strings.Repeat("b", 64)
	name := "api-1"
	state := "running"
	restarts := 0
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/version":
			_, _ = fmt.Fprint(w, `{"ApiVersion":"1.55"}`)
		case "/v1.55/containers/json":
			var filters map[string][]string
			if err := json.Unmarshal([]byte(r.URL.Query().Get("filters")), &filters); err != nil || !slices.Equal(filters["label"], []string{"com.docker.compose.project=p", "com.docker.compose.service=api"}) {
				t.Errorf("wrong filters: %v", filters)
			}
			_ = json.NewEncoder(w).Encode([]dockerapi.ContainerSummary{{ID: id, Names: []string{"/" + name}, State: state, Labels: map[string]string{"com.docker.compose.project": "p", "com.docker.compose.service": "api"}}})
		case "/v1.55/containers/" + id + "/json":
			_, _ = fmt.Fprintf(w, `{"Id":%q,"State":{"Status":%q},"Config":{"Labels":{"com.docker.compose.project":"p","com.docker.compose.service":"api"}}}`, id, state)
		case "/v1.55/containers/" + id + "/restart":
			restarts++
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected Engine call %s", r.URL)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer engine.Close()
	s, store, _, _ := newTestServer(t, "")
	s.factory = &provider.DirectFactory{}
	for _, access := range []string{model.AccessReadOnly, model.AccessManage} {
		if err := store.SaveConnection(model.Connection{ID: access, Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: access, Docker: &model.DockerConnection{Endpoint: engine.URL}}); err != nil {
			t.Fatal(err)
		}
	}
	h := signedInHandler(t, s)
	call := func(access, path, revision string, want int) dockerapi.ComposePlan {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/connections/"+access+"/docker/compose/"+path, strings.NewReader(fmt.Sprintf(`{"project":"p","service":"api","action":"restart","revision":%q}`, revision)))
		resp := httptest.NewRecorder()
		h.ServeHTTP(resp, req)
		if resp.Code != want {
			t.Fatalf("%s: %d %s", path, resp.Code, resp.Body.String())
		}
		var plan dockerapi.ComposePlan
		if want == http.StatusOK {
			if err := json.Unmarshal(resp.Body.Bytes(), &plan); err != nil {
				t.Fatal(err)
			}
		}
		return plan
	}
	call(model.AccessReadOnly, "preview", "", http.StatusForbidden)
	p := call(model.AccessManage, "preview", "", http.StatusOK)
	state = "exited"
	call(model.AccessManage, "apply", p.Revision, http.StatusConflict)
	if restarts != 0 {
		t.Fatalf("stale apply made %d changes", restarts)
	}
	state = "running"
	name = "renamed"
	call(model.AccessManage, "apply", p.Revision, http.StatusConflict)
	p = call(model.AccessManage, "preview", "", http.StatusOK)
	result := call(model.AccessManage, "apply", p.Revision, http.StatusOK)
	if result.Status != "completed" || restarts != 1 {
		t.Fatalf("got %s, %d restarts", result.Status, restarts)
	}
}
