package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

type historyIntegrationRuntime struct {
	*autoIntegrationRuntime
	failNext bool
}

func (p *historyIntegrationRuntime) ProviderFor(model.Connection) (provider.Provider, error) {
	return p, nil
}

func (p *historyIntegrationRuntime) UpdateContainerImage(ctx context.Context, id string, target dockerapi.ImageUpdateTarget) (string, error) {
	if p.failNext {
		p.failNext = false
		return "", errors.New("fixture replacement failed")
	}
	return p.autoIntegrationRuntime.UpdateContainerImage(ctx, id, target)
}

func TestUpdateHistorySchedulerPersistence(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	oldID, newID := strings.Repeat("a", 64), strings.Repeat("b", 64)
	oldDigest := "sha256:" + strings.Repeat("1", 64)
	targetDigest := "sha256:" + strings.Repeat("2", 64)
	identity := imageregistry.Identity{Running: true, Reference: "nginx:latest", ObservedID: oldDigest, ConfigID: oldDigest, Platform: imageregistry.Platform{OS: "linux", Architecture: "amd64"}}
	runtime := &historyIntegrationRuntime{autoIntegrationRuntime: &autoIntegrationRuntime{ids: []string{oldID}, identities: map[string]imageregistry.Identity{oldID: identity}, replacements: []string{newID}}, failNext: true}
	s.factory = runtime
	s.registry = &autoIntegrationRegistry{target: targetDigest}
	if err := state.SaveConnection(model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/history-fixture.sock"}}); err != nil {
		t.Fatal(err)
	}
	if err := state.SaveConnection(model.Connection{ID: "other", Name: "other", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/other-fixture.sock"}}); err != nil {
		t.Fatal(err)
	}
	h := signedInHandler(t, s)
	scheduleRequest(t, h, http.MethodPut, `{"enabled":true}`)
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, true, oldID)
	now := time.Now().UTC().Add(time.Minute)
	s.runImageCheckSchedules(context.Background(), now)
	s.runImageCheckSchedules(context.Background(), now.Add(2*time.Hour))
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, false, newID)
	reopened, err := store.Open(state.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	s.state = reopened
	get := func(query string) (int, map[string]json.RawMessage) {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/docker/update-history"+query, nil))
		var v map[string]json.RawMessage
		if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
			t.Fatalf("history %d: %s", w.Code, w.Body)
		}
		return w.Code, v
	}
	code, body := get("")
	if code != http.StatusOK {
		t.Fatalf("history %d: %s", code, body)
	}
	var entries []map[string]any
	if err := json.Unmarshal(body["attempts"], &entries); err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected two persisted attempts after unenrollment and reopen, got %+v", entries)
	}
	if entries[0]["outcome"] != "updated" || entries[1]["outcome"] != "failed" {
		t.Fatalf("outcomes: %+v", entries)
	}
	for _, e := range entries {
		if e["previous_digest"] != oldDigest || e["attempted_digest"] != targetDigest || e["container_id"] != oldID {
			t.Fatalf("digest or source mismatch: %+v", e)
		}
	}
	if entries[0]["replacement_container_id"] != newID {
		t.Fatalf("replacement mismatch: %+v", entries[0])
	}
	_, filtered := get("?failures_only=true")
	var failures []map[string]any
	if err := json.Unmarshal(filtered["attempts"], &failures); err != nil || len(failures) != 1 || failures[0]["outcome"] != "failed" {
		t.Fatalf("failures: %s", filtered["attempts"])
	}
	_, page := get("?limit=1")
	var first []map[string]any
	if err := json.Unmarshal(page["attempts"], &first); err != nil || len(first) != 1 {
		t.Fatalf("first page: %s", page["attempts"])
	}
	var cursor string
	if err := json.Unmarshal(page["next_cursor"], &cursor); err != nil || cursor == "" {
		t.Fatalf("cursor: %s", page["next_cursor"])
	}
	_, next := get("?limit=1&cursor=" + cursor)
	var second []map[string]any
	if err := json.Unmarshal(next["attempts"], &second); err != nil || len(second) != 1 || first[0]["id"] == second[0]["id"] {
		t.Fatalf("second page: %s", next["attempts"])
	}
	_, other := get("?connection_id=other")
	var none []map[string]any
	if err := json.Unmarshal(other["attempts"], &none); err != nil || len(none) != 0 {
		t.Fatalf("other connection: %s", other["attempts"])
	}
}
