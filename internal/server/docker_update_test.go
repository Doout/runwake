package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

type imageUpdateEngine struct {
	fakeProvider
	live           imageregistry.Identity
	appliedTargets []dockerapi.ImageUpdateTarget
}

func (e *imageUpdateEngine) ProviderFor(model.Connection) (provider.Provider, error) { return e, nil }
func (e *imageUpdateEngine) RegistryImageIdentity(context.Context, string) (imageregistry.Identity, error) {
	return e.live, nil
}
func (e *imageUpdateEngine) UpdateContainerImage(_ context.Context, _ string, target dockerapi.ImageUpdateTarget) (string, error) {
	e.appliedTargets = append(e.appliedTargets, target)
	return strings.Repeat("b", 64), nil
}
func TestImageUpdateRequiresLiveIdentityManageAndConfirmation(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	old, target := "sha256:"+strings.Repeat("1", 64), "sha256:"+strings.Repeat("2", 64)
	engine := &imageUpdateEngine{live: imageregistry.Identity{Running: true, ObservedID: old, Reference: "local.example/app:stable"}}
	s.factory = engine
	for _, access := range []string{model.AccessManage, model.AccessReadOnly} {
		if err := state.SaveConnection(model.Connection{ID: access, Name: access, AccessMode: access, Kind: model.ConnectionDocker, Mode: model.ModeDirect, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}); err != nil {
			t.Fatal(err)
		}
	}
	h := signedInHandler(t, s)
	id := strings.Repeat("a", 64)
	for _, tc := range []struct {
		name, access, container, ref, tag, observed string
		confirmed, locked                           bool
		status                                      int
	}{
		{"read-only", model.AccessReadOnly, id, engine.live.Reference, "stable", old, true, false, 403},
		{"ambiguous id", model.AccessManage, id[:12], engine.live.Reference, "stable", old, true, false, 400},
		{"unconfirmed", model.AccessManage, id, engine.live.Reference, "stable", old, false, false, 400},
		{"changed ref", model.AccessManage, id, "other:stable", "stable", old, true, false, 409},
		{"changed image", model.AccessManage, id, engine.live.Reference, "stable", target, true, false, 409},
		{"wrong local tag", model.AccessManage, id, engine.live.Reference, "testing", old, true, false, 409},
		{"concurrent lifecycle", model.AccessManage, id, engine.live.Reference, "stable", old, true, true, 423},
		{"confirmed local", model.AccessManage, id, engine.live.Reference, "stable", old, true, false, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			if tc.locked {
				release, ok := s.lockDockerMutation(w, model.Connection{ID: "another-saved-connection", Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}, false)
				if !ok {
					t.Fatal("cannot acquire shared lock")
				}
				defer release()
			}
			body, err := json.Marshal(map[string]any{"confirmed": tc.confirmed, "reference": tc.ref, "source": "local_tag", "observed_image_id": tc.observed, "target_tag": tc.tag, "target_image_id": target})
			if err != nil {
				t.Fatal(err)
			}
			route := fmt.Sprintf("/api/v1/connections/%s/docker/containers/%s/update", tc.access, tc.container)
			h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, route, strings.NewReader(string(body))))
			if w.Code != tc.status {
				t.Fatal(w.Code, w.Body.String())
			}
		})
	}
	if len(engine.appliedTargets) != 1 || engine.appliedTargets[0].ConfigID != target || engine.appliedTargets[0].Reference != engine.live.Reference {
		t.Fatal(engine.appliedTargets)
	}
	release, ok := s.lockDockerMutation(httptest.NewRecorder(), model.Connection{ID: "another-saved-connection", Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}, true)
	if !ok {
		t.Fatal("could not acquire mutation lock")
	}
	defer release()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v1/connections/manage/docker/containers/"+id+"/restart", nil))
	if w.Code != 423 || len(engine.restarted) != 0 {
		t.Fatal(w.Code, engine.restarted)
	}
}
