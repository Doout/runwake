package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func TestRegistryCheckInspectsSelectedDirectContainer(t *testing.T) {
	id := strings.Repeat("a", 64)
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("unexpected write %s", r.Method)
		}
		switch {
		case r.URL.Path == "/version":
			_, _ = fmt.Fprint(w, `{"ApiVersion":"1.55"}`)
		case strings.HasSuffix(r.URL.Path, "/json"):
			_, _ = fmt.Fprintf(w, `{"Id":%q,"Config":{"Image":"private.internal/acme/app"},"State":{"Running":true}}`, id)
		default:
			t.Errorf("unexpected engine path %s", r.URL.Path)
		}
	}))
	defer engine.Close()
	s, state, _, _ := newTestServer(t, "")
	s.factory = &provider.DirectFactory{}
	if err := state.SaveConnection(model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessReadOnly, Docker: &model.DockerConnection{Endpoint: engine.URL}}); err != nil {
		t.Fatal(err)
	}
	handler := signedInHandler(t, s)
	check := func(target string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodPost, "/api/v1/connections/host/docker/containers/"+target+"/check-image?reference=ghcr.io/untrusted/override", strings.NewReader(`{"image":"attacker.example/image"}`))
		handler.ServeHTTP(w, r)
		return w
	}
	for _, tc := range []struct {
		id      string
		status  int
		message string
	}{
		{id, http.StatusOK, `"reference":"private.internal/acme/app"`},
		{strings.Repeat("b", 64), http.StatusBadGateway, "could not verify"},
		{id[:12], http.StatusBadRequest, "full Docker container ID"},
	} {
		w := check(tc.id)
		if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.message) {
			t.Fatalf("status %d: %s", w.Code, w.Body)
		}
	}
	for range cap(s.registryChecks) {
		s.registryChecks <- struct{}{}
	}
	w := check(id)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("missing concurrency limit %d: %v", w.Code, w.Header())
	}
}
