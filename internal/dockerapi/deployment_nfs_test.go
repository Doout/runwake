package dockerapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
)

func TestDeploymentNFSValidation(t *testing.T) {
	for _, name := range []string{"../data", "/tmp", "cache/sub", "cache-", "vaultwarden", "controller", "cache-tunnel", "Cache"} {
		if validateDeploymentSpec(model.DeploymentSpec{Image: "redis", NFSVolume: name, VolumePath: "/data"}) == nil {
			t.Errorf("accepted volume %q", name)
		}
	}
	for _, target := range []string{"", "relative", "/", "/data/.."} {
		if validateDeploymentSpec(model.DeploymentSpec{Image: "redis", NFSVolume: "cache", VolumePath: target}) == nil {
			t.Errorf("accepted mount path %q", target)
		}
	}
}

func TestDeploymentNFSBindAndStart(t *testing.T) {
	ctx := context.Background()
	spec := model.DeploymentSpec{Name: "cache", Image: "redis:7", NFSVolume: "cache-store", VolumePath: "/data"}
	id := strings.Repeat("a", 64)
	imageID := "sha256:" + strings.Repeat("b", 64)
	digest := "docker.io/library/redis@sha256:" + strings.Repeat("c", 64)
	const source = "/mnt/runwake/cache-store/data"
	var inspect ContainerInspect
	mux := http.NewServeMux()
	mux.HandleFunc("GET /version", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(Version{APIVersion: "1.41"})
	})
	mux.HandleFunc("POST /v1.41/images/create", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"status":"complete"}`)) })
	mux.HandleFunc("GET /v1.41/images/", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"Id": imageID, "RepoDigests": []string{digest}, "Config": map[string]any{"Volumes": map[string]any{"/data": struct{}{}}}})
	})
	mux.HandleFunc("POST /v1.41/containers/create", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Labels     map[string]string
			HostConfig struct {
				RestartPolicy struct{ Name string }
				Binds         []string
				Mounts        []struct {
					Type, Source, Target       string
					ReadOnly                   bool
					VolumeOptions, BindOptions json.RawMessage
				}
			}
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		h := body.HostConfig
		if len(h.Mounts) != 1 || len(h.Binds) > 0 || h.RestartPolicy.Name != "no" {
			t.Errorf("unexpected host configuration %+v", h)
			return
		}
		m := h.Mounts[0]
		if m.Type != "bind" || m.Source != source || m.Target != "/data" || m.ReadOnly || m.VolumeOptions != nil || m.BindOptions != nil {
			t.Errorf("unexpected bind %+v", m)
		}
		inspect.ID = id
		inspect.Image = imageID
		inspect.Config.Labels = body.Labels
		inspect.HostConfig.RestartPolicy.Name = h.RestartPolicy.Name
		if err := json.Unmarshal([]byte(`[{"Type":"bind","Source":"/mnt/runwake/cache-store/data","Destination":"/data","RW":true}]`), &inspect.Mounts); err != nil {
			t.Error(err)
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"Id": id})
	})
	mux.HandleFunc("GET /v1.41/containers/"+id+"/json", func(w http.ResponseWriter, _ *http.Request) { _ = json.NewEncoder(w).Encode(inspect) })
	mux.HandleFunc("POST /v1.41/containers/"+id+"/start", func(w http.ResponseWriter, _ *http.Request) {
		if err := json.Unmarshal([]byte(`{"Running":true,"Status":"running","Health":{"Status":"healthy"}}`), &inspect.State); err != nil {
			t.Error(err)
		}
		w.WriteHeader(http.StatusNoContent)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	client, err := New(server.URL, TLSMaterial{})
	if err != nil {
		t.Fatal(err)
	}
	staged, err := client.PrepareDeployment(ctx, "app", "place", spec)
	if err != nil || staged.VolumeName != "" || staged.Fingerprint == "" {
		t.Fatalf("stage %+v: %v", staged, err)
	}
	mounts := inspect.Mounts
	original := mounts[0]
	for name, change := range map[string]func(){
		"missing":   func() { inspect.Mounts = nil },
		"extra":     func() { inspect.Mounts = append(inspect.Mounts, original) },
		"read only": func() { mounts[0].RW = false },
		"target":    func() { mounts[0].Destination = "/other" },
		"volume":    func() { mounts[0].Type = "volume" },
		"policy":    func() { inspect.HostConfig.RestartPolicy.Name = "always" },
		"owner":     func() { inspect.Config.Labels[deploymentLabel] = "other" },
		"source":    func() { mounts[0].Source = "/mnt/runwake/other/data" },
	} {
		t.Run(name, func(t *testing.T) {
			change()
			if client.CheckDeployment(ctx, "app", "place", id, spec) == nil || client.StartDeployment(ctx, "app", "place", id) == nil {
				t.Fatal("accepted drift")
			}
			if name == "source" {
				changed, err := client.InspectDeployment(ctx, "app", "place", id)
				if err != nil || changed.Fingerprint == staged.Fingerprint {
					t.Errorf("source drift missing from fingerprint: %v", err)
				}
			}
			inspect.Mounts = mounts
			mounts[0] = original
			inspect.HostConfig.RestartPolicy.Name = "no"
			inspect.Config.Labels[deploymentLabel] = "app"
		})
	}
	if err := client.StartDeployment(ctx, "app", "place", id); err != nil {
		t.Fatal(err)
	}
}
