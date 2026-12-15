package server

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/storage"
)

const deploymentNFSVolume = "shared-data"

type deploymentNFSTrace struct {
	mu     sync.Mutex
	events []string
}

func (tr *deploymentNFSTrace) add(event string) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	tr.events = append(tr.events, event)
}

func (tr *deploymentNFSTrace) expect(t *testing.T, expected ...string) {
	t.Helper()
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if !slices.Equal(tr.events, expected) {
		t.Errorf("operation order %v, want %v", tr.events, expected)
	}
}

type deploymentNFSTestRuntime struct {
	*deploymentTestRuntime
	trace *deploymentNFSTrace
	spec  model.DeploymentSpec
}

func (n *deploymentNFSTestRuntime) PrepareDeployment(ctx context.Context, app, placement string, spec model.DeploymentSpec) (model.DeploymentInstance, error) {
	n.trace.add("prepare")
	n.spec = spec
	instance, err := n.deploymentTestRuntime.PrepareDeployment(ctx, app, placement, spec)
	if spec.NFSVolume != "" {
		instance.VolumeName = ""
		n.instance = instance
	}
	return instance, err
}

func (n *deploymentNFSTestRuntime) StartDeployment(ctx context.Context, app, placement, container string) error {
	n.trace.add("start")
	err := n.deploymentTestRuntime.StartDeployment(ctx, app, placement, container)
	if n.spec.NFSVolume != "" {
		n.instance.RestartPolicy = "no"
	}
	return err
}

type deploymentNFSTestFactory map[string]provider.Provider

func (f deploymentNFSTestFactory) ProviderFor(c model.Connection) (provider.Provider, error) {
	return f[c.ID], nil
}

func newDeploymentNFSFixture(t *testing.T) (deploymentMoveFixture, *deploymentNFSTestRuntime) {
	t.Helper()
	f := newDeploymentMoveFixture(t, "")
	target := &deploymentNFSTestRuntime{deploymentTestRuntime: f.dst, trace: &deploymentNFSTrace{}}
	f.s.factory = deploymentNFSTestFactory{"src": f.src, "dst": target}
	return f, target
}

// Run the storage side of the API over its real Unix-socket transport. The
// handler can return running and terminal job snapshots without provisioning.
func attachDeploymentNFSController(t *testing.T, s *Server, handler http.HandlerFunc) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "runwake-nfs-") //nolint:usetesting // Unix-socket paths have platform-specific length limits.
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "broker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	broker := &http.Server{Handler: handler}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = broker.Serve(listener)
	}()
	t.Cleanup(func() {
		_ = broker.Close()
		<-done
	})
	s.storageClient, err = newStorageClient(socket)
	if err != nil {
		t.Fatal(err)
	}
}

func callDeploymentNFS(s *Server, name, volume, extra string) *httptest.ResponseRecorder {
	body := `{"name":"` + name + `","image":"nginx:alpine","connection_id":"dst","volume_path":"/data","nfs_volume":"` + volume + `"` + extra + `}`
	return storageRequest(s, http.MethodPost, "/api/v1/deployments", body, "admin", "http://example.com", "application/json", nil)
}

func deploymentNFSNode() storage.Node {
	return storage.Node{ID: "storage-node", ConnectionID: "dst", RuntimeID: "dst", Available: 1}
}

func deploymentNFSExistingVolume() storage.Volume {
	return storage.Volume{Name: deploymentNFSVolume, Node: "storage-node", Profile: "nfs", Port: 22050, State: "ready", Schedule: "off"}
}

type deploymentNFSController struct {
	trace       *deploymentNFSTrace
	node        storage.Node
	volume      storage.Volume
	mounted     bool
	requirePoll bool
	replaceJob  bool
	failAction  string
	failCheck   int
	jobSequence int
	checks      int
}

func (c *deploymentNFSController) serveHTTP(t *testing.T, w http.ResponseWriter, r *http.Request) {
	t.Helper()
	if r.URL.RequestURI() != "/v1/storage" {
		t.Errorf("unexpected storage URL %s", r.URL)
		w.WriteHeader(http.StatusNotFound)
		return
	}
	status := http.StatusOK
	switch r.Method {
	case http.MethodGet:
		c.trace.add("storage-get")
		if job := c.volume.Job; job != nil && job.Status == "running" {
			job.Status = "succeeded"
			if c.replaceJob {
				job.ID = "unrelated-success"
			}
		}
	case http.MethodPost:
		var action storage.Action
		if err := json.NewDecoder(r.Body).Decode(&action); err != nil || action.Name != deploymentNFSVolume {
			t.Errorf("unexpected storage action %+v, %v", action, err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		c.trace.add("storage-" + action.Action)
		switch action.Action {
		case "create":
			if action.Node != c.node.ID || action.Schedule != "hourly" {
				t.Errorf("unexpected allocation request %+v", action)
			}
			c.volume = deploymentNFSExistingVolume()
			c.volume.Schedule = action.Schedule
			c.mounted = true
		case "mount":
			c.mounted = true
		case "check-mount":
			c.checks++
			if !c.mounted {
				t.Error("controller checked mount before provisioning or mounting it")
			}
		default:
			t.Errorf("unexpected storage action %+v", action)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		status = http.StatusAccepted
		c.jobSequence++
		c.volume.Job = &storage.Job{ID: strconv.Itoa(c.jobSequence), Action: action.Action, Status: "succeeded"}
		if c.requirePoll && c.jobSequence == 1 {
			c.volume.Job.Status = "running"
		}
		if action.Action == c.failAction || action.Action == "check-mount" && c.checks == c.failCheck {
			c.volume.Job.Status = "failed"
			c.volume.Job.Message = "private storage detail"
		}
	default:
		t.Errorf("unexpected controller method %s", r.Method)
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	volumes := []storage.Volume{}
	if c.volume.Name != "" {
		volumes = append(volumes, c.volume)
	}
	writeJSON(w, status, storage.Snapshot{
		Nodes:   []storage.Node{c.node},
		Volumes: volumes,
		Busy:    c.volume.Job != nil && c.volume.Job.Status == "running",
	})
}

func TestDeploymentNFSCreate(t *testing.T) {
	for _, tc := range []struct {
		name, request, initialAction string
	}{
		{name: "existing", initialAction: "mount"},
		{name: "new", request: `,"nfs_create":true,"nfs_schedule":"hourly"`, initialAction: "create"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f, target := newDeploymentNFSFixture(t)
			controller := deploymentNFSController{
				node: deploymentNFSNode(), trace: target.trace, volume: deploymentNFSExistingVolume(),
				requirePoll: true,
			}
			if tc.initialAction == "create" {
				controller.volume = storage.Volume{}
			}
			attachDeploymentNFSController(t, f.s, func(w http.ResponseWriter, r *http.Request) {
				controller.serveHTTP(t, w, r)
			})

			response := callDeploymentNFS(f.s, "nfs-app", deploymentNFSVolume, tc.request)
			var created deploymentResponse
			if err := json.Unmarshal(response.Body.Bytes(), &created); err != nil || response.Code != http.StatusCreated {
				t.Fatalf("create returned %d %s (%v)", response.Code, response.Body, err)
			}
			target.trace.expect(t, "storage-get", "storage-"+tc.initialAction, "storage-get", "prepare", "storage-check-mount", "start")
			if created.NFSVolume != deploymentNFSVolume || created.Status != "running" || created.VolumeName != "" ||
				target.spec.NFSVolume != deploymentNFSVolume || target.spec.VolumePath != "/data" || f.src.starts != 0 {
				t.Fatalf("wrong attachment: response %+v, runtime spec %+v", created, target.spec)
			}
			record, err := f.s.state.GetDeployment(created.ID, f.s.secrets)
			if err != nil || record.Spec.NFSVolume != deploymentNFSVolume || record.Placement.NodeID != "dst" || record.Placement.Instance.VolumeName != "" {
				t.Fatalf("persisted deployment %+v, %v", record, err)
			}
		})
	}
}

func TestDeploymentNFSRejectsWrongStorage(t *testing.T) {
	for _, tc := range []struct {
		name, volume, extra string
		change              func(*deploymentNFSController)
		status              int
		controllerCalls     bool
	}{
		{name: "wrong connection", change: func(c *deploymentNFSController) { c.node.ConnectionID = "src" }, status: 409, controllerCalls: true},
		{name: "wrong runtime", change: func(c *deploymentNFSController) { c.node.RuntimeID = "another-daemon" }, status: 409, controllerCalls: true},
		{name: "no pins", change: func(c *deploymentNFSController) { c.node.ConnectionID, c.node.RuntimeID = "", "" }, status: 409, controllerCalls: true},
		{name: "wrong volume node", change: func(c *deploymentNFSController) { c.volume.Node = "another-node" }, status: 409, controllerCalls: true},
		{name: "no existing volume", change: func(c *deploymentNFSController) { c.volume = storage.Volume{} }, status: 409, controllerCalls: true},
		{name: "imported volume", change: func(c *deploymentNFSController) { c.volume.Profile = "vaultwarden" }, status: 409, controllerCalls: true},
		{name: "reserved volume", volume: "vaultwarden", status: 400},
		{name: "invalid schedule", extra: `,"nfs_create":true,"nfs_schedule":"weekly"`, status: 400},
		{name: "schedule on existing volume", extra: `,"nfs_schedule":"daily"`, status: 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f, target := newDeploymentNFSFixture(t)
			controller := deploymentNFSController{node: deploymentNFSNode(), trace: target.trace, volume: deploymentNFSExistingVolume()}
			if tc.change != nil {
				tc.change(&controller)
			}
			attachDeploymentNFSController(t, f.s, func(w http.ResponseWriter, r *http.Request) {
				controller.serveHTTP(t, w, r)
			})
			volume := tc.volume
			if volume == "" {
				volume = deploymentNFSVolume
			}
			w := callDeploymentNFS(f.s, "nfs-app", volume, tc.extra)
			if w.Code != tc.status {
				t.Fatalf("create returned %d %s, want %d", w.Code, w.Body, tc.status)
			}
			if tc.controllerCalls {
				target.trace.expect(t, "storage-get")
			} else {
				target.trace.expect(t)
			}
		})
	}
}

func TestDeploymentNFSJobFailure(t *testing.T) {
	for _, tc := range []struct {
		name, action, extra  string
		prepared, replaceJob bool
	}{
		{name: "mount fails", action: "mount"},
		{name: "create fails", action: "create", extra: `,"nfs_create":true,"nfs_schedule":"hourly"`},
		{name: "start check fails", action: "check-mount", prepared: true},
		{name: "another job succeeds", action: "mount", replaceJob: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f, target := newDeploymentNFSFixture(t)
			controller := deploymentNFSController{
				node: deploymentNFSNode(), trace: target.trace, volume: deploymentNFSExistingVolume(),
				failAction: tc.action,
			}
			if tc.replaceJob {
				controller.failAction = ""
				controller.requirePoll = true
				controller.replaceJob = true
			}
			if tc.action == "create" {
				controller.volume = storage.Volume{}
			}
			attachDeploymentNFSController(t, f.s, func(w http.ResponseWriter, r *http.Request) {
				controller.serveHTTP(t, w, r)
			})
			w := callDeploymentNFS(f.s, "nfs-app", deploymentNFSVolume, tc.extra)
			if w.Code != http.StatusBadGateway || strings.Contains(w.Body.String(), "private storage detail") {
				t.Fatalf("failed storage job returned %d %s", w.Code, w.Body)
			}
			if tc.prepared {
				target.trace.expect(t, "storage-get", "storage-mount", "prepare", "storage-check-mount")
			} else if tc.replaceJob {
				target.trace.expect(t, "storage-get", "storage-"+tc.action, "storage-get")
			} else {
				target.trace.expect(t, "storage-get", "storage-"+tc.action)
			}
			records, err := f.s.state.ListDeployments()
			if err != nil {
				t.Fatal(err)
			}
			index := slices.IndexFunc(records, func(d model.Deployment) bool { return d.Spec.Name == "nfs-app" })
			if index < 0 {
				t.Fatal("deployment was not recorded")
			}
			d := records[index]
			if d.Status != "failed" || d.Spec.NFSVolume != deploymentNFSVolume ||
				(d.Placement.Instance.ContainerID != "") != tc.prepared || d.Placement.Instance.Running ||
				strings.Contains(d.Message, "private storage detail") || target.instance.Running {
				t.Fatalf("unsafe failed placement %+v", d)
			}
		})
	}
}

func TestDeploymentNFSExclusiveAndRetained(t *testing.T) {
	t.Parallel()
	f, target := newDeploymentNFSFixture(t)
	controller := deploymentNFSController{node: deploymentNFSNode(), trace: target.trace, volume: deploymentNFSExistingVolume()}
	attachDeploymentNFSController(t, f.s, func(w http.ResponseWriter, r *http.Request) {
		controller.serveHTTP(t, w, r)
	})
	response := callDeploymentNFS(f.s, "nfs-app", deploymentNFSVolume, "")
	var created deploymentResponse
	if err := json.Unmarshal(response.Body.Bytes(), &created); err != nil || response.Code != http.StatusCreated {
		t.Fatalf("create returned %d %s (%v)", response.Code, response.Body, err)
	}
	if w := callDeploymentNFS(f.s, "other-app", deploymentNFSVolume, ""); w.Code != http.StatusConflict {
		t.Fatalf("second writer returned %d %s", w.Code, w.Body)
	}
	if w := callDeploymentRoute(f.s, http.MethodPost, "/"+created.ID+"/move/preview", `{"connection_id":"src"}`); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "NFS") {
		t.Fatalf("move preview returned %d %s", w.Code, w.Body)
	}
	f.s.deploymentPreviews.Store(created.ID, deploymentPreview{
		Token: "unexpired-preview", TargetConnectionID: "src", ExpiresAt: time.Now().Add(time.Minute),
	})
	if w := callDeploymentRoute(f.s, http.MethodPost, "/"+created.ID+"/move", `{"token":"unexpired-preview"}`); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "NFS") {
		t.Fatalf("move returned %d %s", w.Code, w.Body)
	}
	if w := callDeploymentRoute(f.s, http.MethodPost, "/"+created.ID+"/retire", `{"name":"nfs-app","generation":1}`); w.Code != http.StatusOK {
		t.Fatalf("retirement returned %d %s", w.Code, w.Body)
	}
	d, err := f.s.state.GetDeployment(created.ID, f.s.secrets)
	if err != nil || d.Status != "retired" || d.Spec.NFSVolume != deploymentNFSVolume || target.instance.ContainerID != "" {
		t.Fatalf("retired deployment %+v, %v", d, err)
	}
	if w := callDeploymentNFS(f.s, "other-app", deploymentNFSVolume, ""); w.Code != http.StatusCreated {
		t.Fatalf("reattachment after retirement returned %d %s", w.Code, w.Body)
	}
	target.trace.expect(t, "storage-get", "storage-mount", "prepare", "storage-check-mount", "start",
		"storage-get", "storage-mount", "prepare", "storage-check-mount", "start")
}

func TestDeploymentLocalVolumeDoesNotCallNFSController(t *testing.T) {
	t.Parallel()
	f, target := newDeploymentNFSFixture(t)
	attachDeploymentNFSController(t, f.s, func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("local volume called storage controller: %s %s", r.Method, r.URL)
		w.WriteHeader(http.StatusInternalServerError)
	})
	response := callDeploymentRoute(f.s, http.MethodPost, "", `{"name":"local-app","image":"nginx:alpine","connection_id":"dst","volume_path":"/data"}`)
	var created deploymentResponse
	if err := json.Unmarshal(response.Body.Bytes(), &created); err != nil || response.Code != http.StatusCreated {
		t.Fatalf("create returned %d %s (%v)", response.Code, response.Body, err)
	}
	if created.VolumeName != created.PlacementID+"-data" || target.spec.NFSVolume != "" {
		t.Fatalf("local volume: response %+v, runtime spec %+v", created, target.spec)
	}
	target.trace.expect(t, "prepare", "start")
}

func TestDeploymentNFSRequiresStorageAndSameOriginJSON(t *testing.T) {
	t.Parallel()
	f, target := newDeploymentNFSFixture(t)
	const body = `{"name":"nfs-app","image":"nginx:alpine","connection_id":"dst","volume_path":"/data","nfs_volume":"shared-data"}`
	const endpoint = "/api/v1/deployments"

	w := storageRequest(f.s, http.MethodPost, endpoint, body, "admin", "http://example.com", "application/json", nil)
	if w.Code != http.StatusNotFound {
		t.Errorf("disabled storage returned %d %s", w.Code, w.Body)
	}
	attachDeploymentNFSController(t, f.s, func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("invalid deployment called storage controller: %s %s", r.Method, r.URL)
		w.WriteHeader(http.StatusInternalServerError)
	})
	for _, tc := range []struct {
		name, origin, contentType, body string
		status                          int
	}{
		{"missing origin", "", "application/json", body, http.StatusForbidden},
		{"foreign origin", "http://elsewhere.example", "application/json", body, http.StatusForbidden},
		{"plain text", "http://example.com", "text/plain", body, http.StatusUnsupportedMediaType},
		{"missing mount path", "http://example.com", "application/json", strings.Replace(body, `"volume_path":"/data",`, "", 1), http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := storageRequest(f.s, http.MethodPost, endpoint, tc.body, "admin", tc.origin, tc.contentType, nil)
			if w.Code != tc.status {
				t.Errorf("create returned %d %s, want %d", w.Code, w.Body, tc.status)
			}
		})
	}
	target.trace.expect(t)
}
