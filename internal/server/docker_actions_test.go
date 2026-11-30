package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func TestDockerContainerLifecycle(t *testing.T) {
	const targetID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	const otherID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	var mu sync.Mutex
	var actions []string
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/version":
			_, _ = fmt.Fprint(w, `{"Version":"29.6.1","ApiVersion":"1.55"}`)
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/json"):
			// An all-hex name can resolve to a different container.
			_, _ = fmt.Fprintf(w, `{"Id":%q}`, targetID)
		case r.Method == http.MethodPost:
			mu.Lock()
			actions = append(actions, r.URL.RequestURI())
			mu.Unlock()
			w.WriteHeader(http.StatusNotModified)
		default:
			t.Errorf("unexpected engine request: %s %s", r.Method, r.URL)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer engine.Close()

	s, state, _, _ := newTestServer(t, "")
	s.factory = &provider.DirectFactory{}
	for _, access := range []string{model.AccessReadOnly, model.AccessManage} {
		if err := state.SaveConnection(model.Connection{
			ID: access, Name: access, Kind: model.ConnectionDocker, Mode: model.ModeDirect,
			AccessMode: access, Docker: &model.DockerConnection{Endpoint: engine.URL},
		}); err != nil {
			t.Fatal(err)
		}
	}

	handler := signedInHandler(t, s)
	for _, tc := range []struct {
		name, connectionID, targetID, path, body string
		status                                   int
	}{
		{"read-only start", model.AccessReadOnly, targetID, "/start", "read-only", http.StatusForbidden},
		{"read-only stop", model.AccessReadOnly, targetID, "/stop", "read-only", http.StatusForbidden},
		{"short ID", model.AccessManage, targetID[:12], "/start", "full Docker container ID", http.StatusBadRequest},
		{"wrong ID", model.AccessManage, otherID, "/start", "requested full container ID", http.StatusBadGateway},
		{"invalid timeout", model.AccessManage, targetID, "/stop?timeout_seconds=301", "timeout_seconds", http.StatusBadRequest},
		{"already started", model.AccessManage, targetID, "/start", `"status":"started"`, http.StatusOK},
		{"already stopped", model.AccessManage, targetID, "/stop?timeout_seconds=45", `"status":"stopped"`, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s.workloads.Put(tc.connectionID, []model.Workload{{UID: targetID}}, time.Now())
			response := httptest.NewRecorder()
			request := httptest.NewRequest(http.MethodPost, "/api/v1/connections/"+tc.connectionID+"/docker/containers/"+tc.targetID+tc.path, nil)
			handler.ServeHTTP(response, request)
			if response.Code != tc.status || !strings.Contains(response.Body.String(), tc.body) {
				t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
			}
			_, cached := s.workloads.Get(tc.connectionID)
			if cached != (tc.status != http.StatusOK) {
				t.Fatalf("inventory cache present = %v after status %d", cached, tc.status)
			}
		})
	}
	mu.Lock()
	defer mu.Unlock()
	if len(actions) != 2 || actions[0] != "/v1.55/containers/"+targetID+"/start" || actions[1] != "/v1.55/containers/"+targetID+"/stop?t=45" {
		t.Fatalf("engine actions = %v", actions)
	}
}
