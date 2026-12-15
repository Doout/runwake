package server

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
)

const startPath = "/api/v1/deployments/managed/start"
const startBody = `{"generation":1,"container_id":"source-id"}`

func newDeploymentStartFixture(t *testing.T, failAction string) (deploymentMoveFixture, *deploymentNFSTestRuntime) {
	t.Helper()
	f, target := newDeploymentNFSFixture(t)
	dst, _ := f.s.state.GetConnection("dst")
	f.d.Placement.ConnectionID, f.d.Placement.NodeID = "dst", "dst"
	f.d.Placement.EndpointKey = deploymentEndpointKey(dst)
	f.d.Placement.Instance.RestartPolicy = "no"
	f.d.Spec.NFSVolume, f.d.Spec.VolumePath = deploymentNFSVolume, "/data"
	f.d.Route = &model.DeploymentRoute{Hostname: "app.example.org", Revision: "rev1"}
	if err := f.s.state.SaveDeployment(f.d, f.s.secrets); err != nil {
		t.Fatal(err)
	}
	target.spec = f.d.Spec
	target.instance = f.d.Placement.Instance
	target.instance.Running, target.instance.Ready = false, false
	controller := deploymentNFSController{
		node: deploymentNFSNode(), trace: target.trace, volume: deploymentNFSExistingVolume(), failAction: failAction,
	}
	attachDeploymentNFSController(t, f.s, func(w http.ResponseWriter, r *http.Request) {
		controller.serveHTTP(t, w, r)
	})
	return f, target
}

func startNFS(s *Server) *httptest.ResponseRecorder {
	return storageRequest(s, http.MethodPost, startPath, startBody, "admin", "http://example.com", "application/json", nil)
}

func TestDeploymentStartAfterReboot(t *testing.T) {
	f, target := newDeploymentStartFixture(t, "")
	for _, want := range []string{`{"started":true}`, `{"started":false}`} {
		w := startNFS(f.s)
		if w.Code != http.StatusOK || strings.TrimSpace(w.Body.String()) != want {
			t.Fatalf("start returned %d %s, want %s", w.Code, w.Body, want)
		}
	}
	target.trace.expect(t, "storage-get", "storage-mount", "storage-check-mount", "start")
	d, err := f.s.state.GetDeployment(f.d.ID, f.s.secrets)
	if err != nil || !reflect.DeepEqual(d, f.d) || target.stops != 0 {
		t.Fatalf("start changed the deployment or stopped the container: %v", err)
	}
}

func TestDeploymentStartGuards(t *testing.T) {
	f, target := newDeploymentStartFixture(t, "")
	for _, tc := range []struct {
		token, origin, mime, body string
		status                    int
	}{
		{"", "http://example.com", "application/json", startBody, 401},
		{"admin", "", "application/json", startBody, 403},
		{"admin", "https://elsewhere.example", "application/json", startBody, 403},
		{"admin", "http://example.com", "text/plain", startBody, 415},
		{"admin", "http://example.com", "application/json", startBody + "{}", 400},
		{"admin", "http://example.com", "application/json", strings.Replace(startBody, "1", "2", 1), 409},
		{"admin", "http://example.com", "application/json", strings.Replace(startBody, "source-id", "other", 1), 409},
	} {
		w := storageRequest(f.s, http.MethodPost, startPath, tc.body, tc.token, tc.origin, tc.mime, nil)
		if w.Code != tc.status {
			t.Errorf("got %d %s, want %d", w.Code, w.Body, tc.status)
		}
	}
	target.instance.Fingerprint = "changed"
	if w := startNFS(f.s); w.Code != 409 {
		t.Errorf("changed fingerprint: %d %s", w.Code, w.Body)
	}
	target.instance = f.d.Placement.Instance
	target.instance.Ready = false
	if w := startNFS(f.s); w.Code != 409 {
		t.Errorf("running but unhealthy: %d %s", w.Code, w.Body)
	}
	f.d.Spec.NFSVolume = ""
	if err := f.s.state.SaveDeployment(f.d, f.s.secrets); err != nil {
		t.Fatal(err)
	}
	if w := startNFS(f.s); w.Code != 409 {
		t.Errorf("local volume: %d %s", w.Code, w.Body)
	}
	target.trace.expect(t)
	if target.stops != 0 {
		t.Error("stopped an existing container")
	}
}

func TestDeploymentStartFailures(t *testing.T) {
	for _, action := range []string{"mount", "check-mount", "start"} {
		t.Run(action, func(t *testing.T) {
			f, target := newDeploymentStartFixture(t, action)
			target.startErr = errors.New("private runtime detail")
			w := startNFS(f.s)
			if w.Code != 502 || strings.Contains(w.Body.String(), "private") || target.stops != 0 || (target.starts != 0) != (action == "start") {
				t.Fatalf("unexpected result %d %s, starts=%d stops=%d", w.Code, w.Body, target.starts, target.stops)
			}
		})
	}
}
