package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
)

func TestDeploymentStorePersistsEncryptedEnvironment(t *testing.T) {
	dir := t.TempDir()
	state, secrets := openDeploymentStore(t, dir)
	app := model.Deployment{
		ID: "deployment_one",
		Spec: model.DeploymentSpec{
			Name: "app", Image: "example/app:1",
			Env: map[string]string{"APP_SECRET": "very-private-environment-value", "EMPTY": ""},
		},
		Placement: model.DeploymentPlacement{ConnectionID: "docker", PlacementID: "one"},
		Status:    "running",
	}
	if err := state.SaveDeployment(app, secrets); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, deploymentFile)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("deployment file permissions = %v, want 0600", info.Mode().Perm())
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(data, []byte("APP_SECRET")) || bytes.Contains(data, []byte(app.Spec.Env["APP_SECRET"])) {
		t.Fatal("deployment file contains plaintext environment data")
	}
	state, secrets = openDeploymentStore(t, dir)
	records, err := state.ListDeployments()
	if err != nil {
		t.Fatal(err)
	}
	if len(records) != 1 || records[0].ID != app.ID || len(records[0].Spec.Env) > 0 {
		t.Fatal("deployment list did not omit the private environment")
	}
	got, err := state.GetDeployment(app.ID, secrets)
	if err != nil {
		t.Fatal(err)
	}
	if got.Placement != app.Placement || !maps.Equal(got.Spec.Env, app.Spec.Env) {
		t.Fatal("deployment placement or environment did not survive reopening the store")
	}
	serialized, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(serialized, []byte("APP_SECRET")) || bytes.Contains(serialized, []byte(app.Spec.Env["APP_SECRET"])) {
		t.Fatal("deployment serialization exposed the private environment")
	}
	if _, lookupErr := state.GetDeployment("missing", secrets); !errors.Is(lookupErr, os.ErrNotExist) {
		t.Fatalf("missing deployment returned %v", lookupErr)
	}

	// An encrypted environment belongs to its original deployment ID.
	stored, err := state.readDeployments()
	if err != nil {
		t.Fatal(err)
	}
	other := stored[app.ID]
	other.ID = "deployment_two"
	stored[other.ID] = other
	if err := state.writeDeployments(stored); err != nil {
		t.Fatal(err)
	}
	if _, err := state.GetDeployment(other.ID, secrets); err == nil {
		t.Fatal("accepted an environment encrypted for a different deployment")
	}
}

func TestDeploymentStoreRecoversInterruptedMove(t *testing.T) {
	dir := t.TempDir()
	state, secrets := openDeploymentStore(t, dir)
	source := model.DeploymentPlacement{
		ConnectionID: "docker", PlacementID: "one", EndpointKey: "source-engine",
		Instance: model.DeploymentInstance{ContainerID: "source-container", VolumeName: "source-data"},
	}
	target := model.DeploymentPlacement{
		ConnectionID: "podman", PlacementID: "two", EndpointKey: "target-engine",
		Instance: model.DeploymentInstance{ContainerID: "target-container", VolumeName: "target-data"},
	}
	move := model.Deployment{
		ID: "deployment_moving", Placement: source, Pending: &target, Generation: 2,
		Spec: model.DeploymentSpec{Name: "moving", VolumePath: "/data", Env: map[string]string{"PASSWORD": "move-secret"}}, Status: "copying",
	}
	if err := state.SaveDeployment(move, secrets); err != nil {
		t.Fatal(err)
	}
	if err := state.SaveDeployment(model.Deployment{ID: "deployment_ready", Status: "running"}, nil); err != nil {
		t.Fatal(err)
	}
	state, _ = openDeploymentStore(t, dir)
	if err := state.RecoverInterruptedDeployments(); err != nil {
		t.Fatal(err)
	}
	state, secrets = openDeploymentStore(t, dir)
	got, err := state.GetDeployment(move.ID, secrets)
	if err != nil {
		t.Fatal(err)
	}
	if got.Status != "interrupted" || got.ID != move.ID || got.Generation != move.Generation || got.Placement != source || got.Pending == nil || *got.Pending != target || !maps.Equal(got.Spec.Env, move.Spec.Env) {
		t.Fatal("recovery did not preserve both placements and the saved specification")
	}
	if !strings.Contains(got.Message, "copying") || !strings.Contains(got.Message, "current data") {
		t.Fatalf("interrupted move did not explain the phase and data recovery: %q", got.Message)
	}
	ready, err := state.GetDeployment("deployment_ready", nil)
	if err != nil || ready.Status != "running" {
		t.Fatalf("recovery changed a settled deployment: %q, %v", ready.Status, err)
	}
}

func openDeploymentStore(t *testing.T, dir string) (*Store, *SecretStore) {
	t.Helper()
	state, err := Open(dir, model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	secrets, err := OpenSecretStore(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	return state, secrets
}

func TestDeploymentStoreReservesCurrentAppNameAcrossConnections(t *testing.T) {
	for _, tc := range []struct {
		status      string
		containerID string
		reserved    bool
	}{
		{status: "preparing", reserved: true},
		{status: "running", containerID: "source-container", reserved: true},
		{status: "interrupted", reserved: true},
		{status: "retiring", reserved: true},
		{status: "retired"},
		{status: "failed"},
		{status: "failed", containerID: "source-container", reserved: true},
	} {
		t.Run(tc.status+tc.containerID, func(t *testing.T) {
			state, _ := openDeploymentStore(t, t.TempDir())
			original := model.Deployment{
				ID: "deployment_one", Spec: model.DeploymentSpec{Name: "app"}, Status: tc.status,
				Placement: model.DeploymentPlacement{
					ConnectionID: "docker", Instance: model.DeploymentInstance{ContainerID: tc.containerID},
				},
			}
			if err := state.SaveDeployment(original, nil); err != nil {
				t.Fatal(err)
			}
			other := model.Deployment{
				ID: "deployment_two", Spec: model.DeploymentSpec{Name: "app"}, Status: "preparing",
				Placement: model.DeploymentPlacement{ConnectionID: "podman"},
			}
			err := state.SaveDeployment(other, nil)
			if tc.reserved && !errors.Is(err, ErrDeploymentNameInUse) || !tc.reserved && err != nil {
				t.Fatalf("reserved name = %t, SaveDeployment returned %v", tc.reserved, err)
			}
		})
	}
}

func TestRecoveryPreservesPendingHostnameReservation(t *testing.T) {
	state, secrets := openDeploymentStore(t, t.TempDir())
	d := model.Deployment{ID: "app_initial", Status: "reserving", Spec: model.DeploymentSpec{Name: "app"}, Route: &model.DeploymentRoute{Hostname: "app.example.test", Intent: "reserve"}}
	if err := state.SaveDeployment(d, secrets); err != nil {
		t.Fatal(err)
	}
	if err := state.RecoverInterruptedDeployments(); err != nil {
		t.Fatal(err)
	}
	got, err := state.GetDeployment(d.ID, secrets)
	if err != nil || got.Status != "failed" || got.Route == nil || *got.Route != *d.Route {
		t.Fatalf("recovery lost the claim: %+v, %v", got, err)
	}
	if err := state.SaveDeployment(model.Deployment{ID: "app_other", Spec: d.Spec}, secrets); !errors.Is(err, ErrDeploymentNameInUse) {
		t.Fatal("failed deployment released its name before route cleanup")
	}
}

func TestInterruptedSuspensionRecoversSourceRouting(t *testing.T) {
	state, secrets := openDeploymentStore(t, t.TempDir())
	d := model.Deployment{ID: "app", Status: "suspending", Route: &model.DeploymentRoute{Revision: "old", Intent: "suspend"}, Placement: model.DeploymentPlacement{PlacementID: "source"}, Pending: &model.DeploymentPlacement{PlacementID: "staged"}}
	if err := state.SaveDeployment(d, secrets); err != nil {
		t.Fatal(err)
	}
	if err := state.RecoverInterruptedDeployments(); err != nil {
		t.Fatal(err)
	}
	got, err := state.GetDeployment(d.ID, secrets)
	if err != nil || got.Status != "route_pending" || got.Placement != d.Placement || got.Pending != nil || len(got.Retained) != 1 || got.Retained[0] != *d.Pending || got.Route == nil || *got.Route != *d.Route {
		t.Fatalf("lost source or route intent: %+v, %v", got, err)
	}
}
