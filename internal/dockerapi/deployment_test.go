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

func TestPrepareDeploymentPinsImageAndStagesOwnedVolume(t *testing.T) {
	for _, tc := range []struct {
		name                                    string
		move, anonymous, existing, portConflict bool
	}{
		{name: "deploy"}, {name: "move", move: true}, {name: "image declares extra volume", anonymous: true},
		{name: "existing volume", existing: true}, {name: "published port conflict", portConflict: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := strings.Repeat("a", 64)
			imageID := "sha256:" + strings.Repeat("b", 64)
			digest := "docker.io/library/redis@sha256:" + strings.Repeat("c", 64)
			spec := model.DeploymentSpec{Name: "cache", Image: "redis:7", Env: map[string]string{"SETTING": "on"}, VolumePath: "/data", ContainerPort: 6379, HostPort: 16379}
			ref := "docker.io/library/redis:7"
			if tc.move {
				spec.ImageDigest = digest
				ref = digest
			}
			app, placement := "app_1", "inst_1"
			volume := deploymentVolumeName(placement)
			var body struct {
				Image      string
				Labels     map[string]string
				Env        []string
				HostConfig struct {
					RestartPolicy struct{ Name string }
					Mounts        []struct {
						Source, Target, Type string
						VolumeOptions        struct{ NoCopy bool }
					}
					PortBindings map[string][]struct{ HostPort string }
				}
			}
			vol := deploymentVolumeInfo{Name: volume, Driver: "local", Labels: map[string]string{deploymentLabel: app, placementLabel: placement}}
			creates := 0
			mux := http.NewServeMux()
			mux.HandleFunc("GET /version", func(w http.ResponseWriter, _ *http.Request) {
				_ = json.NewEncoder(w).Encode(Version{APIVersion: "1.41"})
			})
			mux.HandleFunc("GET /v1.41/containers/json", func(w http.ResponseWriter, _ *http.Request) {
				if tc.portConflict {
					_, _ = w.Write([]byte(`[{"Ports":[{"PublicPort":16379,"Type":"tcp"}]}]`))
					return
				}
				_, _ = w.Write([]byte("[]"))
			})
			mux.HandleFunc("POST /v1.41/images/create", func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Query().Get("fromImage") != ref {
					t.Errorf("unexpected pull %v", r.URL.Query())
				}
				_, _ = w.Write([]byte(`{"status":"complete"}`))
			})
			mux.HandleFunc("GET /v1.41/images/", func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1.41/images/"+ref+"/json" {
					t.Errorf("wrong inspect path %v", r.URL.Path)
				}
				volumes := map[string]any{"/data": struct{}{}}
				if tc.anonymous {
					volumes["/extra"] = struct{}{}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"Id": imageID, "RepoDigests": []string{digest}, "Config": map[string]any{"Volumes": volumes}})
			})
			mux.HandleFunc("GET /v1.41/volumes", func(w http.ResponseWriter, _ *http.Request) {
				var existing []deploymentVolumeInfo
				if tc.existing {
					existing = []deploymentVolumeInfo{vol}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"Volumes": existing})
			})
			mux.HandleFunc("GET /v1.41/volumes/"+volume, func(w http.ResponseWriter, _ *http.Request) { _ = json.NewEncoder(w).Encode(vol) })
			mux.HandleFunc("POST /v1.41/volumes/create", func(w http.ResponseWriter, r *http.Request) {
				var input deploymentVolumeInfo
				if err := json.NewDecoder(r.Body).Decode(&input); err != nil || !input.owned(app, placement) {
					t.Errorf("volume ownership %v %v", input, err)
				}
				_ = json.NewEncoder(w).Encode(vol)
			})
			mux.HandleFunc("POST /v1.41/containers/create", func(w http.ResponseWriter, r *http.Request) {
				creates++
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
				}
				if body.Image != imageID || body.HostConfig.RestartPolicy.Name != "no" || body.Labels[deploymentDigestLabel] != digest || body.Labels["com.centurylinklabs.watchtower.enable"] != "false" || len(body.HostConfig.Mounts) != 1 || body.HostConfig.Mounts[0].Source != volume || body.HostConfig.Mounts[0].VolumeOptions.NoCopy != tc.move {
					t.Errorf("invalid staged configuration %+v", body)
				}
				_ = json.NewEncoder(w).Encode(map[string]string{"Id": id})
			})
			mux.HandleFunc("GET /v1.41/containers/"+id+"/json", func(w http.ResponseWriter, _ *http.Request) {
				_ = json.NewEncoder(w).Encode(map[string]any{"Id": id, "Image": imageID, "Config": map[string]any{"Labels": body.Labels, "Env": body.Env}, "HostConfig": body.HostConfig, "State": map[string]string{"Status": "created"}, "Mounts": []any{map[string]any{"Type": "volume", "Name": volume, "Destination": "/data", "RW": true}}})
			})
			server := httptest.NewServer(mux)
			defer server.Close()
			client, err := New(server.URL, TLSMaterial{})
			if err != nil {
				t.Fatal(err)
			}
			result, err := client.PrepareDeployment(context.Background(), app, placement, spec)
			if tc.anonymous || tc.existing || tc.portConflict {
				if err == nil || creates != 0 {
					t.Fatalf("unsafe creation %v %d", err, creates)
				}
				return
			}
			if err != nil || result.ContainerID != id || result.ImageID != imageID || result.ImageDigest != digest || result.Running || result.RestartPolicy != "no" || len(result.Fingerprint) != 64 || result.VolumeName != volume {
				t.Fatalf("result %+v, err %v", result, err)
			}
		})
	}
}

func TestDeploymentStopFencesBeforeStopping(t *testing.T) {
	for _, mode := range []string{"stop", "already stopped", "ignored fence", "wrong owner", "daemon still running"} {
		t.Run(mode, func(t *testing.T) {
			id := strings.Repeat("d", 64)
			running := mode != "already stopped"
			policy := "always"
			stops := 0
			mux := http.NewServeMux()
			mux.HandleFunc("GET /version", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"ApiVersion":"1.41"}`)) })
			mux.HandleFunc("GET /v1.41/containers/"+id+"/json", func(w http.ResponseWriter, _ *http.Request) {
				status := "exited"
				if running {
					status = "running"
				}
				owner := "app"
				if mode == "wrong owner" {
					owner = "other"
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"Id": id, "Config": map[string]any{"Labels": map[string]string{deploymentLabel: owner, placementLabel: "place"}}, "HostConfig": map[string]any{"RestartPolicy": map[string]string{"Name": policy}}, "State": map[string]any{"Running": running, "Status": status}})
			})
			mux.HandleFunc("POST /v1.41/containers/"+id+"/update", func(w http.ResponseWriter, r *http.Request) {
				var body struct{ RestartPolicy struct{ Name string } }
				_ = json.NewDecoder(r.Body).Decode(&body)
				if body.RestartPolicy.Name != "no" {
					t.Errorf("bad requested policy %v", body)
				}
				if mode != "ignored fence" {
					policy = body.RestartPolicy.Name
				}
				w.WriteHeader(http.StatusOK)
			})
			mux.HandleFunc("POST /v1.41/containers/"+id+"/stop", func(w http.ResponseWriter, _ *http.Request) {
				if policy != "no" {
					t.Error("stopped before confirmed fence")
				}
				stops++
				if mode != "daemon still running" {
					running = false
				}
				w.WriteHeader(http.StatusNoContent)
			})
			server := httptest.NewServer(mux)
			defer server.Close()
			c, _ := New(server.URL, TLSMaterial{})
			err := c.StopDeployment(context.Background(), "app", "place", id)
			ok := mode == "stop" || mode == "already stopped"
			if (err == nil) != ok {
				t.Fatalf("result %v", err)
			}
			if (mode == "already stopped" || mode == "wrong owner" || mode == "ignored fence") && stops != 0 {
				t.Fatal("unexpected stop")
			}
		})
	}
}

func TestPodmanDeploymentFingerprintSurvivesFirstStart(t *testing.T) {
	const app = "app"
	const placement = "placement"
	id := strings.Repeat("d", 64)
	phase := "created"
	mux := http.NewServeMux()
	mux.HandleFunc("GET /version", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"ApiVersion":"1.41"}`)) })
	mux.HandleFunc("GET /v1.41/containers/"+id+"/json", func(w http.ResponseWriter, _ *http.Request) {
		host := map[string]any{"RestartPolicy": map[string]string{"Name": "no"}, "Ulimits": []any{}}
		config := map[string]any{"Labels": map[string]string{deploymentLabel: app, placementLabel: placement, deploymentDefaultEnvLabel: "HOSTNAME"}, "Env": []string{"TEST=1", "HOME=/custom"}}
		state := map[string]any{"Status": "created", "Running": false}
		if phase != "created" {
			state = map[string]any{"Status": "running", "Running": true}
			host["RestartPolicy"] = map[string]string{"Name": "always"}
			host["Annotations"] = map[string]string{"io.container.manager": "libpod"}
			host["Ulimits"] = []any{map[string]any{"Name": "RLIMIT_NOFILE", "Soft": 524288, "Hard": 524288}}
			config["Annotations"] = host["Annotations"]
			config["Env"] = []string{"HOME=/custom", "HOSTNAME=runtime", "TEST=1"}
		}
		if phase == "config changed" {
			config["Env"] = []string{"TEST=1", "HOME=/wrong", "HOSTNAME=runtime"}
		}
		if phase == "health pending" {
			config["Healthcheck"] = map[string]any{"Test": []string{"CMD", "true"}}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"Id": id, "HostConfig": host, "Config": config, "State": state})
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	c, _ := New(server.URL, TLSMaterial{})
	inspect := func() model.DeploymentInstance {
		t.Helper()
		i, err := c.InspectDeployment(context.Background(), app, placement, id)
		if err != nil {
			t.Fatal(err)
		}
		return i
	}
	before := inspect()
	phase = "running"
	running := inspect()
	if before.Fingerprint != running.Fingerprint || !running.Ready {
		t.Fatalf("unexpected changed identity on first start %+v %+v", before, running)
	}
	phase = "config changed"
	if inspect().Fingerprint == before.Fingerprint {
		t.Fatal("portable config drift passed")
	}
	phase = "health pending"
	if inspect().Ready {
		t.Fatal("missing configured health check was reported ready")
	}
}

func TestDeploymentFieldsCanonicalizesNestedObjectKeys(t *testing.T) {
	first := fields{"Labels": json.RawMessage(`{"b":"2","a":"1"}`)}
	second := fields{"Labels": json.RawMessage(`{"a":"1","b":"2"}`)}
	a, err := json.Marshal(deploymentFields(first, "Labels"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(deploymentFields(second, "Labels"))
	if err != nil {
		t.Fatal(err)
	}
	if string(a) != string(b) {
		t.Fatal("reordered JSON labels changed the fingerprint")
	}
}

func TestPodmanDeploymentIdentityUsesRuntimeHostname(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /version", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"ApiVersion":"1.41"}`)) })
	name := "node2"
	nonce := "one"
	mux.HandleFunc("GET /v1.41/info", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]string{"Name": name, "ID": nonce, "DockerRootDir": "/home/service/storage", "BuildahVersion": "1.0"})
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	c, _ := New(server.URL, TLSMaterial{})
	inspect := func() DeploymentEngineIdentity {
		t.Helper()
		i, err := c.DeploymentEngineID(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		return i
	}
	node := inspect()
	nonce = "two"
	if node != inspect() {
		t.Fatal("random Podman ID changed identity")
	}
	name = "node3"
	if node == inspect() {
		t.Fatal("nodes sharing the storage path must differ by hostname")
	}
	name = ""
	if _, err := c.DeploymentEngineID(context.Background()); err == nil {
		t.Fatal("accepted incomplete Podman identity")
	}
}
