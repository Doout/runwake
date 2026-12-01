package dockerapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/imageregistry"
)

func TestSingleContainerImageUpdate(t *testing.T) {
	id, replacement, peer := strings.Repeat("a", 64), strings.Repeat("b", 64), strings.Repeat("c", 64)
	original, image, oldManifest, newManifest := "sha256:"+strings.Repeat("1", 64), "sha256:"+strings.Repeat("2", 64), "sha256:"+strings.Repeat("3", 64), "sha256:"+strings.Repeat("4", 64)
	platform := imageregistry.Platform{OS: "linux", Architecture: "amd64"}
	for _, scenario := range []string{"success", "window closed during staging", "unhealthy", "rollback removal failure", "unconfirmed restart", "rejected stop", "stop response lost", "rename responses lost", "moved tag", "dependent", "config drift", "cleanup failure", "stale evidence", "self"} {
		t.Run(scenario, func(t *testing.T) {
			var operations []string
			name, stage, oldRunning, newRunning := "app", "", true, false
			fixture := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				path := strings.TrimPrefix(r.URL.Path, "/v1.50")
				record := func(s string) { operations = append(operations, s) }
				var response any
				switch path {
				case "/version":
					response = map[string]string{"ApiVersion": "1.50"}
				case "/containers/json":
					response = []any{map[string]string{"Id": id}, map[string]string{"Id": peer}}
				case "/containers/" + peer + "/json":
					host := map[string]any{}
					if scenario == "dependent" {
						host["NetworkMode"] = "container:" + id
					}
					response = map[string]any{"HostConfig": host}
				case "/containers/" + id + "/json", "/containers/" + replacement + "/json":
					container, ref, manifest, tag, actualName, running := id, original, oldManifest, "app:stable", name, oldRunning
					if path == "/containers/"+replacement+"/json" {
						container, ref, manifest, actualName, running = replacement, image, newManifest, stage, newRunning
						if scenario == "moved tag" {
							manifest = oldManifest
						}
					}
					status := "created"
					if running {
						status = "running"
					}
					health := "healthy"
					if (scenario == "unhealthy" || scenario == "rollback removal failure" || scenario == "unconfirmed restart") && container == replacement {
						health = "unhealthy"
					}
					host := map[string]any{"Binds": []string{"/host:/bind:ro"}, "RestartPolicy": map[string]string{"Name": "unless-stopped"}}
					if scenario == "config drift" && stage != "" {
						host["Memory"] = 4096
					}
					hostname := container[:12]
					if scenario == "self" {
						hostname = "runwake-control"
					}
					response = map[string]any{"Id": container, "Image": ref, "Name": "/" + actualName,
						"ImageManifestDescriptor": map[string]any{"Digest": manifest, "Platform": platform},
						"Config":                  map[string]any{"Image": tag, "Hostname": hostname, "Labels": map[string]string{"com.docker.compose.project": "test"}},
						"State":                   map[string]any{"Running": running, "Status": status, "Health": map[string]string{"Status": health}},
						"HostConfig":              host, "Mounts": []any{map[string]any{"Type": "volume", "Name": "keep", "Destination": "/data", "RW": true}},
						"NetworkSettings": map[string]any{"Networks": map[string]any{"custom": map[string]any{"NetworkID": "discard", "Aliases": []string{"svc", container[:12]}}}, "Ports": map[string]any{"80/tcp": []any{map[string]string{"HostIp": "::1", "HostPort": "3022"}}}},
					}
				case "/images/create":
					if r.URL.Query().Get("fromImage") != "app:stable" || r.URL.Query().Get("platform") != "linux/amd64" {
						t.Errorf("pull query %v", r.URL.Query())
					}
					record("pull")
					response = map[string]string{"status": "complete"}
				case "/containers/create":
					record("create")
					stage = r.URL.Query().Get("name")
					var cfg fields
					if err := json.NewDecoder(r.Body).Decode(&cfg); err != nil {
						t.Error(err)
					}
					host := readField[fields](cfg, "HostConfig")
					vols := readField[[]fields](host, "Mounts")
					network := readField[map[string]map[string]fields](cfg, "NetworkingConfig")["EndpointsConfig"]["custom"]
					if len(vols) != 1 || readField[string](vols[0], "Source") != "keep" || readField[string](vols[0], "Target") != "/data" || !reflect.DeepEqual(readField[[]string](host, "Binds"), []string{"/host:/bind:ro"}) || readField[map[string]string](cfg, "Labels")["com.docker.compose.project"] != "test" || readField[map[string]string](host, "RestartPolicy")["Name"] != "unless-stopped" || !strings.Contains(string(host["PortBindings"]), "3022") || !reflect.DeepEqual(readField[[]string](network, "Aliases"), []string{"svc"}) || network["NetworkID"] != nil {
						t.Errorf("lost config %s", cfg)
					}
					response = map[string]string{"Id": replacement}
				case "/containers/" + id + "/stop":
					record("stop original")
					if scenario == "rejected stop" {
						http.Error(w, "denied", http.StatusForbidden)
						return
					}
					oldRunning = false
					if scenario == "stop response lost" {
						http.Error(w, "response lost", http.StatusBadGateway)
						return
					}
				case "/containers/" + id + "/rename":
					record("rename original")
					name = r.URL.Query().Get("name")
					if scenario == "rename responses lost" {
						http.Error(w, "response lost", http.StatusBadGateway)
						return
					}
				case "/containers/" + replacement + "/rename":
					record("rename staged")
					stage = r.URL.Query().Get("name")
				case "/containers/" + replacement + "/start":
					record("start staged")
					newRunning = true
				case "/containers/" + id + "/start":
					record("start original")
					oldRunning = scenario != "unconfirmed restart"
				case "/containers/" + id, "/containers/" + replacement:
					if r.Method != http.MethodDelete || r.URL.Query().Get("v") != "0" {
						t.Errorf("unsafe removal %s %v", r.Method, r.URL)
					}
					if path == "/containers/"+id {
						record("remove original")
						if scenario == "cleanup failure" {
							http.Error(w, "busy", http.StatusConflict)
							return
						}
					} else {
						record("remove staged")
						if scenario == "rollback removal failure" {
							http.Error(w, "unavailable", http.StatusServiceUnavailable)
							return
						}
					}
				default:
					t.Errorf("unexpected request %s %s", r.Method, path)
					http.NotFound(w, r)
					return
				}
				if response != nil {
					_ = json.NewEncoder(w).Encode(response)
				}
			}))
			defer fixture.Close()
			client, err := New(fixture.URL, TLSMaterial{})
			if err != nil {
				t.Fatal(err)
			}
			target := ImageUpdateTarget{Reference: "app:stable", ObservedID: original, ConfigID: image, ManifestID: newManifest, Platform: platform, Source: "registry"}
			windowClosed := errors.New("window closed")
			if scenario == "window closed during staging" {
				target.Automatic = true
				target.BeforeStop = func() error { return windowClosed }
			}
			if scenario == "stale evidence" {
				target.ObservedID = image
			}
			got, err := client.updateContainerImage(context.Background(), id, target, serverContainerIdentity{hostname: "runwake-control"})
			ops := strings.Join(operations, ", ")
			var recovery *ImageUpdateRecoveryError
			hasRecovery := errors.As(err, &recovery)
			wantRestored := scenario == "unhealthy" || scenario == "rename responses lost" || scenario == "stop response lost"
			wantIncomplete := scenario == "unconfirmed restart" || scenario == "rollback removal failure"
			if hasRecovery != (wantRestored || wantIncomplete) || hasRecovery && recovery.Restored != wantRestored {
				t.Fatalf("unexpected recovery classification: %+v", err)
			}
			switch scenario {
			case "window closed during staging":
				if !errors.Is(err, windowClosed) || !oldRunning || got != "" || ops != "pull, create, remove staged" {
					t.Fatalf("expected original running and staging removed: %v %s", err, ops)
				}
			case "stop response lost":
				if !oldRunning || strings.Contains(ops, "rename original") {
					t.Fatal("expected verified restoration after lost stop response")
				}
			case "unconfirmed restart":
				if oldRunning || !strings.Contains(ops, "start original") {
					t.Fatal("expected unsuccessful restart")
				}
			case "rejected stop":
				if !oldRunning || strings.Contains(ops, "rename original") {
					t.Fatal("original must remain in place")
				}
			case "success", "cleanup failure":
				if got != replacement || (err != nil) != (scenario == "cleanup failure") || ops != "pull, create, stop original, rename original, rename staged, start staged, remove original" {
					t.Fatalf("result %q %v; operations %s", got, err, ops)
				}
			case "rename responses lost":
				if err == nil || strings.Contains(err.Error(), "recovery incomplete") || !oldRunning || name != "app" || ops != "pull, create, stop original, rename original, remove staged, rename original, start original" {
					t.Fatalf("failed recovery from uncertain renames %s %v", ops, err)
				}
			case "rollback removal failure":
				if err == nil || !strings.Contains(err.Error(), "recovery incomplete") || oldRunning || strings.Contains(ops, "start original") {
					t.Fatalf("unsafe rollback %s %v", ops, err)
				}
			case "unhealthy":
				if err == nil || got != "" || name != "app" || !oldRunning || ops != "pull, create, stop original, rename original, rename staged, start staged, remove staged, rename original, start original" {
					t.Fatalf("rollback %s %v", ops, err)
				}
			case "moved tag", "config drift":
				if !errors.Is(err, ErrImageUpdateStale) || ops != "pull, create, remove staged" {
					t.Fatalf("staging %s %v", ops, err)
				}
			default:
				if err == nil || ops != "" {
					t.Fatalf("preflight %s %v", ops, err)
				}
			}
		})
	}
}

func TestProcessContainerID(t *testing.T) {
	a, b := strings.Repeat("a", 64), strings.Repeat("b", 64)
	hostMount := "32 10 1:2 / /var/lib/docker/rootfs/overlayfs/" + a + " rw - overlay none rw"
	etcMount := func(id, file string) string {
		return "34 10 1:2 /docker/containers/" + id + "/" + file + " /etc/" + file + " rw - ext4 /dev/sda1 rw"
	}
	for _, tc := range []struct{ name, cgroup, mountinfo, want string }{
		{"private cgroup", "0::/", etcMount(a, "hosts") + "\n" + etcMount(a, "hostname"), a},
		{"host daemon", "0::/system.slice/runwake.service", hostMount, ""},
		{"unrelated mount", "0::/", "34 10 1:2 /docker/containers/" + a + "/hostname /tmp/mounted rw", ""},
		{"ambiguous", "0::/", etcMount(a, "hosts") + "\n" + etcMount(b, "hostname"), ""},
		{"systemd", "0::/system.slice/docker-" + b + ".scope", hostMount, b},
		{"cgroup v1", "5:cpu:/docker/" + a, "", a},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if id := processContainerID(tc.cgroup, tc.mountinfo); id != tc.want {
				t.Errorf("got %s, want %s", id, tc.want)
			}
		})
	}
}

func TestUpdateServerIdentity(t *testing.T) {
	var v updateInspect
	v.ID = strings.Repeat("a", 64)
	v.State.Running = true
	v.State.Status = "running"
	v.ContainerInspect.Config.Hostname = "shared"
	for _, tc := range []struct {
		name   string
		server serverContainerIdentity
		refuse bool
	}{
		{"actual self", serverContainerIdentity{id: v.ID}, true},
		{"distinct with same hostname", serverContainerIdentity{id: strings.Repeat("b", 64), hostname: "shared", containerized: true}, false},
		{"unknown containerized", serverContainerIdentity{hostname: "different", containerized: true}, true},
		{"unknown host", serverContainerIdentity{hostname: "different"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := supportedUpdate(v, tc.server); (err != nil) != tc.refuse {
				t.Fatalf("refuse %t, got %v", tc.refuse, err)
			}
		})
	}
}
