package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

type deploymentTestRuntime struct {
	*fakeProvider
	node                                   string
	instance                               model.DeploymentInstance
	prepareErr, startErr, copyErr, stopErr error
	preparing, release                     chan struct{}
	starts, stops                          int
	onCopy                                 func(model.DeploymentPlacement, model.DeploymentPlacement)
}

func (n *deploymentTestRuntime) DeploymentNodeID(context.Context) (string, error) { return n.node, nil }
func (n *deploymentTestRuntime) PreflightDeployment(context.Context, model.DeploymentSpec) error {
	return nil
}
func (n *deploymentTestRuntime) PrepareDeployment(_ context.Context, _, placement string, s model.DeploymentSpec) (model.DeploymentInstance, error) {
	if n.preparing != nil {
		close(n.preparing)
		<-n.release
	}
	n.instance = model.DeploymentInstance{ContainerID: placement, ImageID: "image-id", ImageDigest: "example@sha256:abc", Fingerprint: n.node + "-fingerprint", RestartPolicy: "no"}
	if s.VolumePath != "" {
		n.instance.VolumeName = placement + "-data"
	}
	return n.instance, n.prepareErr
}
func (n *deploymentTestRuntime) InspectDeployment(context.Context, string, string, string) (model.DeploymentInstance, error) {
	return n.instance, nil
}
func (n *deploymentTestRuntime) CheckDeployment(context.Context, string, string, string, model.DeploymentSpec) error {
	return nil
}
func (n *deploymentTestRuntime) StartDeployment(context.Context, string, string, string) error {
	n.starts++
	n.instance.RestartPolicy, n.instance.Running, n.instance.Ready = "always", true, true
	return n.startErr
}
func (n *deploymentTestRuntime) StopDeployment(context.Context, string, string, string) error {
	n.stops++
	if n.stopErr != nil {
		return n.stopErr
	}
	n.instance.RestartPolicy, n.instance.Running, n.instance.Ready = "no", false, false
	return nil
}
func (n *deploymentTestRuntime) DeploymentVolumeForRetirement(context.Context, string, string) (string, error) {
	return n.instance.VolumeName, nil
}
func (n *deploymentTestRuntime) RemoveDeployment(context.Context, string, string, string) error {
	n.instance = model.DeploymentInstance{}
	return nil
}
func (n *deploymentTestRuntime) PreflightDeploymentVolume(context.Context) error { return nil }
func (n *deploymentTestRuntime) CopyDeploymentVolume(_ context.Context, _ provider.DeploymentRuntime, _ string, src, dst model.DeploymentPlacement, _ string) error {
	if n.onCopy != nil {
		n.onCopy(src, dst)
	}
	return n.copyErr
}
func (n *deploymentTestRuntime) DeploymentContainerIDs(context.Context, string, []string) ([]string, error) {
	if n.instance.ContainerID != "" {
		return []string{n.instance.ContainerID}, nil
	}
	return nil, nil
}

type deploymentTestFactory map[string]*deploymentTestRuntime

func (f deploymentTestFactory) ProviderFor(c model.Connection) (provider.Provider, error) {
	return f[c.ID], nil
}

type deploymentMoveFixture struct {
	s        *Server
	src, dst *deploymentTestRuntime
	d        model.Deployment
}

func newDeploymentMoveFixture(t *testing.T, volume string) deploymentMoveFixture {
	t.Helper()
	s, state, _, p := newTestServer(t, "admin")
	if err := s.auth.admin.Create("admin", "managed-app-test"); err != nil {
		t.Fatal(err)
	}
	f := deploymentTestFactory{}
	for _, id := range []string{"src", "dst"} {
		if err := state.SaveConnection(model.Connection{ID: id, Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/" + id + ".sock"}}); err != nil {
			t.Fatal(err)
		}
		f[id] = &deploymentTestRuntime{fakeProvider: p, node: id}
	}
	s.factory = f
	src, _ := state.GetConnection("src")
	instance := model.DeploymentInstance{ContainerID: "source-id", ImageID: "image-id", ImageDigest: "example@sha256:abc", Fingerprint: "initial", RestartPolicy: "always", Running: true, Ready: true}
	if volume != "" {
		instance.VolumeName = "original-data"
	}
	f["src"].instance = instance
	d := model.Deployment{ID: "managed", Placement: model.DeploymentPlacement{PlacementID: "original", ConnectionID: "src", NodeID: "src", EndpointKey: deploymentEndpointKey(src), Instance: instance}, Spec: model.DeploymentSpec{Name: "test", Image: "example:latest", ImageDigest: instance.ImageDigest, VolumePath: volume, Env: map[string]string{"KEY": "secret-content"}}, Status: "running", Generation: 1}
	if err := state.SaveDeployment(d, s.secrets); err != nil {
		t.Fatal(err)
	}
	return deploymentMoveFixture{s, f["src"], f["dst"], d}
}

func (f deploymentMoveFixture) request(action, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/api/v1/deployments/managed/move"+action, strings.NewReader(body))
	r.Header.Set("Authorization", "Bearer admin")
	w := httptest.NewRecorder()
	f.s.Handler().ServeHTTP(w, r)
	return w
}

func (f deploymentMoveFixture) approval(t *testing.T) string {
	t.Helper()
	w := f.request("/preview", `{"connection_id":"dst"}`)
	var preview deploymentPreview
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &preview) != nil || preview.Token == "" {
		t.Fatalf("preview %d %s", w.Code, w.Body.String())
	}
	return `{"token":"` + preview.Token + `"}`
}

func TestDeploymentMoveChecksSourceAndTargetIdentity(t *testing.T) {
	f := newDeploymentMoveFixture(t, "")
	body := f.approval(t)
	f.dst.node = "new-daemon"
	if w := f.request("", body); w.Code != 409 || f.src.stops != 0 {
		t.Fatalf("retargeted approval %d %s", w.Code, w.Body.String())
	}
	f.dst.node = "dst"
	f.src.instance.Fingerprint = "different"
	if w := f.request("", body); w.Code != 409 || f.src.stops != 0 {
		t.Fatalf("drifted approval %d", w.Code)
	}
	f.src.instance.Fingerprint = "initial"
	f.dst.instance.ContainerID = f.src.instance.ContainerID
	if w := f.request("/preview", `{"connection_id":"dst"}`); w.Code != 409 {
		t.Fatalf("source alias accepted %d", w.Code)
	}
}

func TestDeploymentMoveSerializesAndRetainsSource(t *testing.T) {
	f := newDeploymentMoveFixture(t, "/data")
	body := f.approval(t)
	f.dst.preparing, f.dst.release = make(chan struct{}), make(chan struct{})
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- f.request("", body) }()
	<-f.dst.preparing
	if replay := f.request("", body); replay.Code != 409 {
		t.Errorf("replayed move %d", replay.Code)
	}
	c, _ := f.s.state.GetConnection("dst")
	if unlock, ok := f.s.tryDockerMutation(c, false); ok {
		unlock()
		t.Error("allowed competing Docker mutation")
	}
	close(f.dst.release)
	w := <-done
	if w.Code != 200 || strings.Contains(w.Body.String(), "secret-content") {
		t.Fatalf("move %d %s", w.Code, w.Body.String())
	}
	d, err := f.s.state.GetDeployment("managed", f.s.secrets)
	if err != nil || d.Generation != 2 || len(d.Retained) != 1 || d.Placement.ConnectionID != "dst" || d.Pending != nil || d.Spec.Env["KEY"] != "secret-content" || f.src.instance.Running || f.src.instance.RestartPolicy != "no" {
		t.Fatalf("invalid cutover result %+v %v", d, err)
	}
}

func TestDeploymentMoveRestoresOnlySafeSource(t *testing.T) {
	for _, tc := range []struct {
		name, volume, status                   string
		copyFailure, startFailure, stopFailure bool
	}{
		{"copy failure restores source", "/data", "running", true, false, false},
		{"target writer requires recovery", "/data", "interrupted", false, true, false},
		{"unconfirmed target stop blocks rollback", "", "interrupted", false, true, true},
		{"stateless failed start restores source", "", "running", false, true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f := newDeploymentMoveFixture(t, tc.volume)
			failure := errors.New("engine detail containing secret-content")
			if tc.copyFailure {
				f.src.copyErr = failure
			}
			if tc.startFailure {
				f.dst.startErr = failure
			}
			if tc.stopFailure {
				f.dst.stopErr = failure
			}
			w := f.request("", f.approval(t))
			d, err := f.s.state.GetDeployment("managed", f.s.secrets)
			if err != nil || w.Code != 502 || d.Status != tc.status || strings.Contains(w.Body.String()+d.Message, "secret-content") {
				t.Fatalf("rollback %d %s %s", w.Code, w.Body.String(), d.Status)
			}
			if f.src.instance.Running != (tc.status == "running") || (d.Pending == nil) != (tc.status == "running") {
				t.Fatalf("unsafe rollback %+v", d)
			}
		})
	}
}

func TestDeploymentCreateAndList(t *testing.T) {
	f := newDeploymentMoveFixture(t, "")
	handler := f.s.Handler()
	call := func(method, body string, authenticated bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/v1/deployments", strings.NewReader(body))
		if authenticated {
			r.Header.Set("Authorization", "Bearer admin")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		if w := call(method, "", false); w.Code != http.StatusUnauthorized {
			t.Fatalf("unauthenticated %s %d", method, w.Code)
		}
	}
	for _, body := range []string{
		`{"name":"bad name","image":"nginx:alpine","connection_id":"dst"}`,
		`{"name":"app","image":"nginx","connection_id":"dst","host_port":8000}`,
		`{"name":"app","image":"nginx","connection_id":"dst","volume_path":"relative"}`,
		`{"name":"app","image":"nginx","connection_id":"dst","env":{"bad=key":"x"}}`,
	} {
		if w := call(http.MethodPost, body, true); w.Code != http.StatusBadRequest {
			t.Fatalf("bad input returned %d", w.Code)
		}
	}
	request := `{"name":"app","image":"nginx:alpine","connection_id":"dst","env":{"PRIVATE_TOKEN":"private-test-value"},"volume_path":"/data"}`
	conn, _ := f.s.state.GetConnection("dst")
	conn.AccessMode = model.AccessReadOnly
	if err := f.s.state.SaveConnection(conn); err != nil {
		t.Fatal(err)
	}
	if w := call(http.MethodPost, request, true); w.Code != http.StatusForbidden {
		t.Fatalf("read-only create %d", w.Code)
	}
	conn.AccessMode = model.AccessManage
	if err := f.s.state.SaveConnection(conn); err != nil {
		t.Fatal(err)
	}
	w := call(http.MethodPost, request, true)
	if w.Code != http.StatusCreated || strings.Contains(w.Body.String(), "PRIVATE_TOKEN") || strings.Contains(w.Body.String(), "private-test-value") {
		t.Fatalf("create %d %s", w.Code, w.Body.String())
	}
	var created deploymentResponse
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.ConnectionID != "dst" || created.Status != "running" || created.ContainerName != "runwake-"+created.PlacementID {
		t.Fatalf("unexpected placement: %+v", created)
	}
	d, err := f.s.state.GetDeployment(created.ID, f.s.secrets)
	if err != nil || d.Spec.Env["PRIVATE_TOKEN"] != "private-test-value" {
		t.Fatal("environment missing from saved deployment")
	}
	if w = call(http.MethodGet, "", true); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), created.ID) || strings.Contains(w.Body.String(), "PRIVATE_TOKEN") || strings.Contains(w.Body.String(), "private-test-value") {
		t.Fatal("list missing app or exposing secrets")
	}
	if w = call(http.MethodPost, request, true); w.Code != http.StatusConflict || f.dst.starts != 1 {
		t.Fatal("duplicate deployment name was accepted")
	}
}

func TestDeploymentStageFailureKeepsSourceRunning(t *testing.T) {
	f := newDeploymentMoveFixture(t, "")
	f.dst.prepareErr = errors.New("engine secret")
	w := f.request("", f.approval(t))
	d, err := f.s.state.GetDeployment("managed", f.s.secrets)
	if err != nil || w.Code != http.StatusBadGateway || d.Status != "running" || d.Pending != nil || len(d.Retained) != 1 || !f.src.instance.Running || f.src.stops != 0 || strings.Contains(w.Body.String()+d.Message, "engine secret") {
		t.Fatalf("staging failure %d %+v", w.Code, d)
	}
}
