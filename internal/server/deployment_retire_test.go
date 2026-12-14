package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

type retirementEngine struct {
	*fakeProvider
	provider.DeploymentRuntime
	nodeID      string
	placement   string
	instance    model.DeploymentInstance
	volume      string
	extra       string
	removeLost  bool
	mutationLog *[]string
}

func (e *retirementEngine) DeploymentNodeID(context.Context) (string, error) { return e.nodeID, nil }

func (e *retirementEngine) DeploymentContainerIDs(context.Context, string, []string) ([]string, error) {
	var ids []string
	if e.instance.ContainerID != "" {
		ids = append(ids, e.instance.ContainerID)
	}
	if e.extra != "" {
		ids = append(ids, e.extra)
	}
	return ids, nil
}

func (e *retirementEngine) DeploymentVolumeForRetirement(context.Context, string, string) (string, error) {
	return e.volume, nil
}

func (e *retirementEngine) InspectDeployment(_ context.Context, app, placement, id string) (model.DeploymentInstance, error) {
	if app != "app_test" || placement != e.placement || id != e.instance.ContainerID {
		return model.DeploymentInstance{}, errors.New("ownership changed")
	}
	return e.instance, nil
}

func (e *retirementEngine) CheckDeployment(context.Context, string, string, string, model.DeploymentSpec) error {
	return nil
}

func (e *retirementEngine) StopDeployment(ctx context.Context, app, placement, id string) error {
	if _, err := e.InspectDeployment(ctx, app, placement, id); err != nil {
		return err
	}
	*e.mutationLog = append(*e.mutationLog, "stop "+e.nodeID)
	e.instance.Running = false
	return nil
}

func (e *retirementEngine) RemoveDeployment(ctx context.Context, app, placement, id string) error {
	i, err := e.InspectDeployment(ctx, app, placement, id)
	if err != nil || i.Running {
		return errors.New("not a stopped deployment")
	}
	*e.mutationLog = append(*e.mutationLog, "remove "+e.nodeID)
	e.instance = model.DeploymentInstance{}
	if e.removeLost {
		return errors.New("lost removal response")
	}
	return nil
}

type retirementFactory map[string]*retirementEngine

func (f retirementFactory) ProviderFor(c model.Connection) (provider.Provider, error) {
	return f[c.ID], nil
}

type retirementFixture struct {
	s       *Server
	state   *store.Store
	handler http.Handler
	d       model.Deployment
	engines retirementFactory
	actions []string
}

func newRetirementFixture(t *testing.T) *retirementFixture {
	t.Helper()
	s, state, _, p := newTestServer(t, "")
	f := &retirementFixture{s: s, state: state, engines: make(retirementFactory)}
	f.d = model.Deployment{ID: "app_test", Spec: model.DeploymentSpec{Name: "test-app", VolumePath: "/data", Env: map[string]string{"PW": "test-password"}}, Generation: 2, Status: "running"}
	makePlacement := func(node string, id string, running bool) model.DeploymentPlacement {
		c := model.Connection{ID: node, Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/" + node + ".sock"}}
		if err := state.SaveConnection(c); err != nil {
			t.Fatal(err)
		}
		p := model.DeploymentPlacement{ConnectionID: node, NodeID: node, EndpointKey: deploymentEndpointKey(c), PlacementID: "placement-" + node}
		p.Instance = model.DeploymentInstance{ContainerID: id, Fingerprint: "config", ImageID: "image", ImageDigest: "digest", VolumeName: "data-" + node, Running: running}
		return p
	}
	f.d.Placement = makePlacement("active", strings.Repeat("a", 64), true)
	f.d.Retained = []model.DeploymentPlacement{makePlacement("source", strings.Repeat("b", 64), false), makePlacement("failed-pull", "", false)}
	f.d.Retained[1].Instance = model.DeploymentInstance{}
	for _, placement := range deploymentPlacements(f.d) {
		f.engines[placement.ConnectionID] = &retirementEngine{fakeProvider: p, nodeID: placement.NodeID, placement: placement.PlacementID, instance: placement.Instance, mutationLog: &f.actions}
	}
	f.engines["failed-pull"].volume = "data-failed-pull"
	s.factory = f.engines
	f.handler = signedInHandler(t, s)
	f.save(t)
	return f
}

func (f *retirementFixture) save(t *testing.T) {
	t.Helper()
	if err := f.state.SaveDeployment(f.d, f.s.secrets); err != nil {
		t.Fatal(err)
	}
}

func (f *retirementFixture) retire(body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	f.handler.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v1/deployments/app_test/retire", strings.NewReader(body)))
	return w
}

const confirmRetire = `{"name":"test-app","generation":2}`

func TestDeploymentRetirementResumesAfterLostRemoval(t *testing.T) {
	f := newRetirementFixture(t)
	f.engines["active"].removeLost = true
	if w := f.retire(confirmRetire); w.Code != http.StatusBadGateway {
		t.Fatalf("first retirement: %d %s", w.Code, w.Body.String())
	}
	d, err := f.state.GetDeployment(f.d.ID, f.s.secrets)
	if err != nil || d.Status != "retiring" || d.Spec.Env["PW"] != "test-password" || f.engines["source"].instance.ContainerID == "" {
		t.Fatalf("retirement intent or retained source lost: status=%q err=%v", d.Status, err)
	}
	if recoveryErr := f.state.RecoverInterruptedDeployments(); recoveryErr != nil {
		t.Fatal(recoveryErr)
	}
	for range 2 {
		w := f.retire(confirmRetire)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"volume_name":"data-active"`) || !strings.Contains(w.Body.String(), `"volume_name":"data-source"`) || !strings.Contains(w.Body.String(), `"volume_name":"data-failed-pull"`) || strings.Contains(w.Body.String(), "test-password") {
			t.Fatalf("resume retirement: %d %s", w.Code, w.Body.String())
		}
	}
	if want := []string{"stop active", "remove active", "stop source", "remove source"}; !slices.Equal(f.actions, want) {
		t.Fatalf("runtime operations: %v", f.actions)
	}
	d, err = f.state.GetDeployment(f.d.ID, f.s.secrets)
	if err != nil || d.Status != "retired" || len(d.Spec.Env) != 0 || d.Placement.Instance.Running {
		t.Fatalf("final retirement state: status=%q err=%v", d.Status, err)
	}
}

func TestDeploymentRetirementRejectsAmbiguityBeforeStopping(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
		change     func(*retirementFixture)
	}{
		{name: "stale generation", body: `{"name":"test-app","generation":1}`, status: http.StatusConflict},
		{name: "wrong name", body: `{"name":"Test-app","generation":2}`, status: http.StatusConflict},
		{name: "pending cutover", status: http.StatusConflict, change: func(f *retirementFixture) { f.d.Pending = &f.d.Retained[0] }},
		{name: "changed node", status: http.StatusConflict, change: func(f *retirementFixture) { f.engines["source"].nodeID = "replacement" }},
		{name: "unrecorded container", status: http.StatusConflict, change: func(f *retirementFixture) { f.engines["failed-pull"].extra = strings.Repeat("c", 64) }},
		{name: "retained restarted", status: http.StatusConflict, change: func(f *retirementFixture) { f.engines["source"].instance.Running = true }},
		{name: "configuration changed", status: http.StatusConflict, change: func(f *retirementFixture) { f.engines["source"].instance.Fingerprint = "drifted" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newRetirementFixture(t)
			if tc.change != nil {
				tc.change(f)
				f.save(t)
			}
			body := tc.body
			if body == "" {
				body = confirmRetire
			}
			w := f.retire(body)
			if w.Code != tc.status || len(f.actions) != 0 {
				t.Fatalf("retire: %d %s, operations %v", w.Code, w.Body.String(), f.actions)
			}
		})
	}
}
