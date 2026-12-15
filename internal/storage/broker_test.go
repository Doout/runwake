package storage

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testBroker(t *testing.T) *broker {
	t.Helper()
	c := controllerConfig{Nodes: []nodeConfig{{ID: "node1", Target: "operator@node1", UID: 1001, Ports: []int{22050}}}, Vaultwarden: &importConfig{Node: "node1", Port: 22049, Schedule: "hourly"}}
	if err := c.validate(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "state.json")
	records, err := loadAllocations(path, c)
	if err != nil {
		t.Fatal(err)
	}
	return &broker{ctx: context.Background(), path: path, records: records, config: c, run: func(context.Context, operation) error { return nil }}
}

func requestBroker(t *testing.T, b *broker, body string, want int) Snapshot {
	t.Helper()
	method := http.MethodPost
	if body == "" {
		method = http.MethodGet
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := httptest.NewRequest(method, "/v1/storage", strings.NewReader(body)).WithContext(ctx)
	w := httptest.NewRecorder()
	b.ServeHTTP(w, r)
	if w.Code != want || strings.Contains(w.Body.String(), "operator") || strings.Contains(w.Body.String(), "secret") {
		t.Fatalf("unexpected response %d %s", w.Code, w.Body)
	}
	var s Snapshot
	if err := json.Unmarshal(w.Body.Bytes(), &s); err != nil {
		t.Fatal(err)
	}
	return s
}

const createVolume = `{"action":"create","name":"a","node":"node1","schedule":"daily"}`

func TestBrokerReservations(t *testing.T) {
	b := testBroker(t)
	release := make(chan struct{})
	b.run = func(ctx context.Context, _ operation) error {
		if _, ok := ctx.Deadline(); !ok {
			t.Error("missing deadline")
		}
		<-release
		if ctx.Err() != nil {
			t.Error("HTTP request canceled operation")
		}
		return errors.New("secret")
	}
	accepted := requestBroker(t, b, createVolume, 202)
	if !accepted.Busy || accepted.Nodes[0].Available != 0 || accepted.Volumes[1].Job.Status != "running" {
		t.Fatal(accepted)
	}
	requestBroker(t, b, `{"action":"check","name":"vaultwarden"}`, 409)
	interrupted, err := loadAllocations(b.path, b.config)
	if err != nil || interrupted[1].Job.ID != accepted.Volumes[1].Job.ID || interrupted[1].Job.Status != "interrupted" || interrupted[1].State != "failed" {
		t.Fatal(interrupted, err)
	}
	close(release)
	b.workers.Wait()
	failed := requestBroker(t, b, "", 200)
	if failed.Busy || failed.Volumes[1].State != "failed" || failed.Volumes[1].Job.Status != "failed" {
		t.Fatal(failed)
	}
	requestBroker(t, b, createVolume, 409)
	requestBroker(t, b, `{"action":"create","name":"other","node":"node1"}`, 409)
	requestBroker(t, b, `{"action":"backup","name":"a"}`, 409)
	b.run = func(_ context.Context, op operation) error {
		if op.ID == "" || op.ID != interrupted[1].ID || op.Port != 22050 || op.Target != "operator@node1" || op.UID != 1001 || op.Profile != "nfs" || op.Schedule != "daily" {
			t.Error("repair changed allocation")
		}
		return nil
	}
	requestBroker(t, b, `{"action":"repair","name":"a"}`, 202)
	b.workers.Wait()
	reloaded, err := loadAllocations(b.path, b.config)
	if err != nil || reloaded[1].State != "ready" || reloaded[1].Job.Status != "succeeded" {
		t.Fatal(reloaded, err)
	}
	b.config.Nodes[0].Target = "other"
	if _, err = loadAllocations(b.path, b.config); err == nil {
		t.Fatal("accepted changed target")
	}
}

func TestBrokerSchedules(t *testing.T) {
	b := testBroker(t)
	b.run = func(_ context.Context, op operation) error {
		if op.Profile != "vaultwarden" || op.Schedule != "off" || op.ID != "" {
			t.Error("invalid imported operation")
		}
		return errors.New("secret")
	}
	const update = `{"action":"schedule","name":"vaultwarden","schedule":"off"}`
	requestBroker(t, b, update, 202)
	b.workers.Wait()
	if requestBroker(t, b, "", 200).Volumes[0].Schedule != "hourly" {
		t.Fatal("changed schedule after failure")
	}
	b.run = func(context.Context, operation) error { return nil }
	requestBroker(t, b, update, 202)
	b.workers.Wait()
	records, err := loadAllocations(b.path, b.config)
	if err != nil || records[0].Schedule != "off" {
		t.Fatal(records, err)
	}
}

func TestBrokerRejectsUnsafeRequests(t *testing.T) {
	b := testBroker(t)
	for _, body := range []string{
		`{"action":"create","name":"vaultwarden","node":"node1"}`,
		`{"action":"create","name":"a-tunnel","node":"node1"}`,
		`{"action":"create","name":"controller","node":"node1"}`,
		`{"action":"create","name":"a;id","node":"node1"}`,
		`{"action":"create","name":"a","node":"node1","port":22051}`,
		`{"action":"schedule","name":"vaultwarden","schedule":"* * * * *"}`,
		`{"action":"verify","name":"vaultwarden","node":"node1"}`,
		`{"action":"delete","name":"vaultwarden"}`,
		createVolume + "{}",
	} {
		requestBroker(t, b, body, 400)
	}
	requestBroker(t, b, `{"action":"create","name":"a","node":"unknown"}`, 409)
	if len(b.records) != 1 {
		t.Fatal("reserved invalid volume")
	}
	b.config.Nodes[0].Ports = []int{22049}
	if b.config.validate() == nil {
		t.Fatal("duplicate import port accepted")
	}
	b.config.Nodes[0].Ports = []int{22050}
	b.path = filepath.Join(t.TempDir(), "missing", "state")
	requestBroker(t, b, createVolume, 503)
	if _, err := os.Stat(b.path); !errors.Is(err, os.ErrNotExist) || len(b.records) != 1 {
		t.Fatal("reservation proceeded without state")
	}
}

func TestBrokerVerifyWhenMountFailed(t *testing.T) {
	b := testBroker(t)
	b.run = func(context.Context, operation) error { return errMount }
	requestBroker(t, b, `{"action":"check","name":"vaultwarden"}`, 202)
	b.workers.Wait()
	v := requestBroker(t, b, "", 200).Volumes[0]
	if v.State != "failed" || !strings.Contains(v.Job.Message, "Mount") {
		t.Fatal(v)
	}
	b.run = func(context.Context, operation) error { return nil }
	requestBroker(t, b, `{"action":"verify","name":"vaultwarden"}`, 202)
	b.workers.Wait()
	v = requestBroker(t, b, "", 200).Volumes[0]
	if v.State != "failed" || v.Job.Status != "succeeded" {
		t.Fatal(v)
	}
}

func TestControllerDeploymentMapping(t *testing.T) {
	b := testBroker(t)
	n := &b.config.Nodes[0]
	n.ConnectionID, n.RuntimeID = "conn-1", "podman:123"
	if err := b.config.validate(); err != nil {
		t.Fatal(err)
	}
	got := requestBroker(t, b, "", 200).Nodes[0]
	if got.ConnectionID != n.ConnectionID || got.RuntimeID != n.RuntimeID {
		t.Fatal(got)
	}
	for _, pair := range [][2]string{{"conn-1", "docker"}, {"conn-2", "podman:123"}, {"conn-2", ""}, {"", "docker"}, {"conn-2", "bad id"}} {
		c := b.config
		c.Nodes = append(c.Nodes, nodeConfig{ID: "node2", Target: "operator@node2", UID: 1001, ConnectionID: pair[0], RuntimeID: pair[1]})
		if c.validate() == nil {
			t.Fatalf("accepted invalid mapping %q", pair)
		}
	}
}

func TestBrokerMountJobs(t *testing.T) {
	b := testBroker(t)
	for _, body := range []string{
		`{"action":"mount","name":"vaultwarden"}`,
		`{"action":"check-mount","name":"vaultwarden"}`,
		`{"action":"mount","name":"unknown"}`,
		`{"action":"check-mount","name":"a","schedule":"off"}`,
	} {
		requestBroker(t, b, body, 400)
	}
	seen := map[string]bool{}
	for _, body := range []string{createVolume, `{"action":"mount","name":"a"}`, `{"action":"check-mount","name":"a"}`, `{"action":"check","name":"a"}`} {
		accepted := requestBroker(t, b, body, 202).Volumes[1].Job
		b.workers.Wait()
		records, err := loadAllocations(b.path, b.config)
		if err != nil {
			t.Fatal(err)
		}
		v := records[1]
		if accepted.ID == "" || seen[accepted.ID] || accepted.ID == v.ID || accepted.ID != v.Job.ID || v.Job.Status != "succeeded" || v.Schedule != "daily" || v.State != "ready" {
			t.Fatalf("unexpected job transition %+v -> %+v", accepted, v.Job)
		}
		seen[accepted.ID] = true
	}
	b.records[1].State = "failed"
	requestBroker(t, b, `{"action":"mount","name":"a"}`, 409)
}
