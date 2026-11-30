package dockerapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestLocalTagKey(t *testing.T) {
	for ref, want := range map[string]string{
		"nginx":                                             "docker.io/library/nginx:latest",
		"docker.io/nginx:stable":                            "docker.io/library/nginx:stable",
		"index.docker.io/library/nginx:v1":                  "docker.io/library/nginx:v1",
		"team/app":                                          "docker.io/team/app:latest",
		"registry:5000/team/app:stable":                     "registry:5000/team/app:stable",
		"registry:5000/team/app":                            "registry:5000/team/app:latest",
		"localhost/app":                                     "localhost/app:latest",
		"docker.io/localhost/app":                           "docker.io/localhost/app:latest",
		"sha256:" + strings.Repeat("a", 64):                 "",
		strings.Repeat("b", 12):                             "",
		"team/app:stable@sha256:" + strings.Repeat("a", 64): "",
	} {
		if got := localTagKey(ref); got != want {
			t.Errorf("%q: got %q, want %q", ref, got, want)
		}
	}
}

func TestWorkloadLocalImageEvidence(t *testing.T) {
	oldID, newID := "sha256:"+strings.Repeat("1", 64), "sha256:"+strings.Repeat("2", 64)
	oldManifest, newManifest := "sha256:"+strings.Repeat("a", 64), "sha256:"+strings.Repeat("b", 64)
	platform := func(arch string) map[string]string { return map[string]string{"os": "linux", "architecture": arch} }
	manifest := func(id, arch string, available bool) any {
		return map[string]any{"ID": id, "Available": available, "Kind": "image", "ImageData": map[string]any{"Platform": platform(arch)}}
	}
	for _, tc := range []struct {
		name      string
		store     string
		tagID     string
		arch      string
		manifests []any
		wantID    string
	}{
		{"classic retag", "overlay2", newID, "amd64", nil, newID},
		{"classic other architecture", "overlay2", newID, "arm64", nil, ""},
		{"classic same tag", "overlay2", oldID, "amd64", nil, ""},
		{"unknown older API", "overlayfs", newID, "amd64", nil, ""},
		{"tag missing", "overlay2", "", "amd64", nil, ""},
		{"index changed for another architecture", "manifest", newID, "", []any{manifest(oldManifest, "amd64", true), manifest(newManifest, "arm64", true)}, ""},
		{"new matching manifest", "manifest", newID, "", []any{manifest(newManifest, "amd64", true), manifest(oldManifest, "arm64", true)}, newManifest},
		{"not locally available", "manifest", newID, "", []any{manifest(newManifest, "amd64", false)}, ""},
		{"ambiguous platform", "manifest", newID, "", []any{manifest(newManifest, "amd64", true), manifest(oldManifest, "amd64", true)}, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			calls := map[string]int{}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet {
					t.Errorf("unexpected method %s", r.Method)
				}
				path := strings.TrimPrefix(r.URL.Path, "/v1.49")
				mu.Lock()
				calls[path]++
				mu.Unlock()
				var response any
				switch path {
				case "/version":
					response = map[string]string{"ApiVersion": "1.49"}
				case "/containers/json":
					response = []any{map[string]string{"Id": "replica1"}, map[string]string{"Id": "replica2"}}
				case "/containers/replica1/json", "/containers/replica2/json":
					data := map[string]any{"Id": path, "Image": oldID, "Config": map[string]string{"Image": "nginx"}}
					if tc.store == "manifest" {
						data["ImageManifestDescriptor"] = map[string]any{"digest": oldManifest, "platform": platform("amd64")}
					}
					response = data
				case "/images/json":
					if tc.tagID == "" {
						http.Error(w, "forbidden", http.StatusForbidden)
						return
					}
					response = []any{map[string]any{"Id": tc.tagID, "RepoTags": []string{"nginx:latest"}}}
				case "/images/" + newID + "/json", "/images/" + oldID + "/json":
					id := strings.TrimSuffix(strings.TrimPrefix(path, "/images/"), "/json")
					arch := tc.arch
					if id == oldID {
						arch = "amd64"
					}
					response = map[string]any{"Id": id, "Os": "linux", "Architecture": arch, "GraphDriver": map[string]string{"Name": tc.store}, "Manifests": tc.manifests}
				default:
					t.Errorf("unexpected path %s", path)
					http.NotFound(w, r)
					return
				}
				if err := json.NewEncoder(w).Encode(response); err != nil {
					t.Error(err)
				}
			}))
			defer server.Close()
			client, err := New(server.URL, TLSMaterial{})
			if err != nil {
				t.Fatal(err)
			}
			rows, err := client.ListWorkloads(context.Background(), "test", "Test")
			if err != nil || len(rows) != 2 {
				t.Fatalf("inventory returned %v rows and %v", len(rows), err)
			}
			for _, row := range rows {
				evidence := row.Docker.ImageUpdate
				if row.Docker.ImageID != oldID {
					t.Errorf("image ID %q", row.Docker.ImageID)
				}
				if tc.wantID == "" {
					if evidence != nil {
						t.Errorf("unexpected evidence %+v", evidence)
					}
					continue
				}
				wantRunning := oldID
				if tc.store == "manifest" {
					wantRunning = oldManifest
				}
				if evidence == nil || evidence.Source != "local_tag" || evidence.Reference != "nginx" || evidence.AvailableID != tc.wantID || evidence.RunningID != wantRunning {
					t.Errorf("unexpected evidence %+v", evidence)
				}
			}
			mu.Lock()
			defer mu.Unlock()
			if calls["/images/json"] != 1 {
				t.Errorf("image lists: %v", calls)
			}
			for _, id := range []string{oldID, newID} {
				n := calls[fmt.Sprintf("/images/%s/json", id)]
				if n > 1 || (tc.tagID == oldID && n != 0) {
					t.Errorf("inspect calls %v", calls)
				}
			}
		})
	}
}
