package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

type autoEnrollmentTestProvider struct {
	imageUpdateEngine
	ids map[string]string
}

func (p *autoEnrollmentTestProvider) ProviderFor(model.Connection) (provider.Provider, error) {
	return p, nil
}

func (p *autoEnrollmentTestProvider) AutoUpdateIdentities(_ context.Context, ids []string) (map[string]dockerapi.AutoUpdateContainer, error) {
	verified := make(map[string]dockerapi.AutoUpdateContainer, len(ids))
	for _, id := range ids {
		name, ok := p.ids[id]
		if !ok {
			return nil, errors.New("container is no longer eligible")
		}
		verified[id] = dockerapi.AutoUpdateContainer{Identity: imageregistry.Identity{Running: true, Reference: "nginx:stable"}, Name: name}
	}
	return verified, nil
}

func autoEnrollmentTestRequest(t *testing.T, h http.Handler, method string, status int, enabled bool, ids ...string) autoUpdateResponse {
	t.Helper()
	var data []byte
	if method == http.MethodPut {
		var err error
		data, err = json.Marshal(map[string]any{"enabled": enabled, "container_ids": ids})
		if err != nil {
			t.Fatal(err)
		}
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(method, "/api/v1/connections/host/docker/auto-updates", bytes.NewReader(data)))
	if w.Code != status {
		t.Fatalf("got status %d, expected %d: %s", w.Code, status, w.Body)
	}
	var result autoUpdateResponse
	if status == http.StatusOK {
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if result.Enrolled == nil {
			t.Fatal("eligible enrollment response requires an enrollment map")
		}
	}
	return result
}

func TestAutoUpdateEnrollmentAtomicPersistenceAndOrphanRevocation(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	a, b := strings.Repeat("a", 64), strings.Repeat("b", 64)
	conn := model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect,
		AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}
	if err := state.SaveConnection(conn); err != nil {
		t.Fatal(err)
	}
	engine := &autoEnrollmentTestProvider{ids: map[string]string{a: "web"}}
	s.factory = engine
	h := signedInHandler(t, s)
	out := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false)
	if !out.Available || out.ScheduleEnabled || len(out.Enrolled) != 0 {
		t.Fatal(out)
	}
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusBadRequest, true, a[:12])
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusBadRequest, true, a, a)
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusConflict, true, a, b)
	if current := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false); len(current.Enrolled) != 0 {
		t.Fatal("failed bulk request changed enrollments", current)
	}
	out = autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, true, a)
	if out.ScheduleEnabled || len(out.Enrolled) != 1 || out.Enrolled[a].Reference != "nginx:stable" || out.Enrolled[a].Name != "web" {
		t.Fatal(out)
	}
	reopened, err := store.Open(state.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	s.state = reopened
	conn, _ = reopened.GetConnection(conn.ID)
	if err := s.recordAutoUpdate(conn, a, "nginx:stable", "failed", "rollback completed"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.rekeyAutoUpdate(conn, a, b, "other:tag", "nginx:stable"); err != nil {
		t.Fatal(err)
	}
	if current := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false); current.Enrolled[a].Status != "failed" || current.Enrolled[a].LastAttemptAt == nil {
		t.Fatal("incorrect reference rekeyed the enrollment or attempt was lost", current)
	}
	if _, err := s.rekeyAutoUpdate(conn, a, b, "nginx:stable", "nginx:stable"); err != nil {
		t.Fatal(err)
	}
	if current := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false); len(current.Enrolled) != 1 || current.Enrolled[b].Reference != "nginx:stable" {
		t.Fatal("verified replacement did not inherit enrollment", current)
	}
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusConflict, false, a, b)
	if current := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false); len(current.Enrolled) != 1 {
		t.Fatal("the stale disable request changed enrollment", current)
	}
	conn.AccessMode = model.AccessReadOnly
	if err := reopened.SaveConnection(conn); err != nil {
		t.Fatal(err)
	}
	s.factory = fakeFactory{}
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusForbidden, true, b)
	if current := autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, false, b); current.Available || len(current.Enrolled) != 0 {
		t.Fatal("read-only connection could not revoke an orphaned enrollment", current)
	}
}

func TestAutoUpdateEnrollmentCannotReturnAfterConnectionRetargeting(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	id := strings.Repeat("a", 64)
	c := model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect,
		AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/first.sock"}}
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	c, _ = state.GetConnection(c.ID)
	s.factory = &autoEnrollmentTestProvider{ids: map[string]string{id: "web"}}
	h := signedInHandler(t, s)
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, true, id)
	c.Name = "renamed host"
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	if out := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false); len(out.Enrolled) != 1 {
		t.Fatal("renaming changed enrollment", out)
	}
	c.Docker.Endpoint = "unix:///tmp/second.sock"
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	c.Docker.Endpoint = "unix:///tmp/first.sock"
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	if out := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false); len(out.Enrolled) != 0 {
		t.Fatal("retargeting revived enrollment", out)
	}
}
