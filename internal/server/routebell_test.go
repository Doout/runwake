package server

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
)

func TestRoutebellProjectAccessAndWake(t *testing.T) {
	// Keep the test socket below the Unix-domain path length limit on macOS.
	t.Setenv("TMPDIR", "/tmp")
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/version":
			_, _ = fmt.Fprint(w, `{"ApiVersion":"1.55"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/v1.55/containers/json" && r.URL.Query().Get("all") == "1" && r.URL.Query().Get("filters") == `{"label":["com.docker.compose.project"]}`:
			_, _ = fmt.Fprint(w, `[{"State":"paused","Labels":{"com.docker.compose.project":"photo","com.docker.compose.service":"db"}},{"State":"exited","Labels":{"com.docker.compose.project":"photo","com.docker.compose.service":"web","io.routebell.lifecycle.group":"gallery"}}]`)
		default:
			t.Errorf("unexpected Docker operation %s %s", r.Method, r.URL)
			http.NotFound(w, r)
		}
	}))
	defer engine.Close()
	s, state, _, _ := newTestServer(t, "")
	connection := model.Connection{ID: "bound", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: engine.URL}}
	save := func(c model.Connection) {
		t.Helper()
		if err := state.SaveConnection(c); err != nil {
			t.Fatal(err)
		}
	}
	save(connection)
	other := connection
	other.ID = "other"
	save(other)
	s.factory = &provider.DirectFactory{}

	socket := filepath.Join(t.TempDir(), "admin.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	at := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	var wakes atomic.Int32
	var starts atomic.Int32
	var mode atomic.Value
	mode.Store("asleep")
	admin := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		group := routebellSnapshot{Name: "gallery", Project: "photo", Members: []string{"web", "db"}, State: "asleep", CanWake: true, SleptAt: &at}
		switch r.URL.Path {
		case "/status":
			if r.Method != http.MethodGet {
				t.Error(r.Method)
			}
			report := map[string]routebellSnapshot{}
			switch mode.Load().(string) {
			case "old":
				group = routebellSnapshot{Name: "gallery", State: "asleep"}
			case "partial":
				group.Members = []string{"web"}
			case "duplicate":
				report["extra"] = routebellSnapshot{Name: "extra", Project: "photo", Members: []string{"db"}, State: "awake"}
			case "awake":
				group.State = "awake"
			case "maintenance":
				group.State = "maintenance"
			case "unknown sleep":
				group.SleptAt = nil
			case "redirect":
				http.Redirect(w, r, "http://routebell/maintenance/gallery", http.StatusTemporaryRedirect)
				return
			}
			report["gallery"] = group
			_ = json.NewEncoder(w).Encode(map[string]any{"groups": report})
		case "/wake/gallery":
			if r.Method != http.MethodPost {
				t.Error(r.Method)
			}
			wakes.Add(1)
			if mode.Load().(string) != "awake" {
				starts.Add(1)
			}
			group.State = "awake"
			mode.Store("awake")
			_ = json.NewEncoder(w).Encode(group)
		default:
			t.Errorf("unexpected controller route %s", r.URL)
			http.NotFound(w, r)
		}
	}))
	_ = admin.Listener.Close()
	admin.Listener = listener
	admin.Start()
	defer admin.Close()
	s.routebell, err = newRoutebellController(Config{State: state, RoutebellConnectionID: "bound", RoutebellSocket: socket})
	if err != nil {
		t.Fatal(err)
	}
	handler := signedInHandler(t, s)
	const path = "/api/v1/connections/bound/docker/routebell"
	const body = `{"project":"photo","group":"gallery"}`
	request := func(handler http.Handler, method, url, body string, code int, contains string) string {
		t.Helper()
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(method, url, strings.NewReader(body)))
		if response.Code != code || !strings.Contains(response.Body.String(), contains) {
			t.Fatalf("%s %s: %d %s, expected %d %q", method, url, response.Code, response.Body, code, contains)
		}
		return response.Body.String()
	}
	request(s.Handler(), "GET", path, "", 401, "")
	request(s.Handler(), "POST", path+"/wake", body, 401, "")
	request(handler, "GET", strings.Replace(path, "bound", "other", 1), "", 200, `"configured":false`)
	request(handler, "POST", strings.Replace(path, "bound", "other", 1)+"/wake", body, 409, "not configured")
	request(handler, "GET", path, "", 200, `"slept_at":"2026-11-30T10:00:00Z"`)
	for _, invalid := range []string{"old", "partial", "duplicate"} {
		mode.Store(invalid)
		request(handler, "GET", path, "", 200, `"groups":[]`)
		request(handler, "POST", path+"/wake", body, 409, "membership")
	}
	mode.Store("unknown sleep")
	if got := request(handler, "GET", path, "", 200, `"can_wake":true`); strings.Contains(got, "slept_at") {
		t.Fatal(got)
	}
	mode.Store("maintenance")
	request(handler, "POST", path+"/wake", body, 409, "current state")
	mode.Store("redirect")
	request(handler, "GET", path, "", 502, "unavailable")
	mode.Store("asleep")
	request(handler, "POST", path+"/wake", `{"group":"../maintenance/gallery","project":"photo"}`, 400, "valid Compose")
	request(handler, "POST", path+"/wake", `{"group":"gallery","project":"photo","url":"https://example.test"}`, 400, "unknown field")
	request(handler, "POST", path+"/wake", `{"group":"gallery","project":"elsewhere"}`, 409, "membership")
	connection, _ = state.GetConnection(connection.ID)
	connection.AccessMode = model.AccessReadOnly
	save(connection)
	request(handler, "GET", path, "", 200, `"can_wake":false`)
	request(handler, "POST", path+"/wake", body, 403, "Manage")
	connection.AccessMode = model.AccessManage
	save(connection)
	if wakes.Load() != 0 {
		t.Fatal("unexpected wake")
	}
	request(handler, "POST", path+"/wake", body, 200, `"state":"awake"`)
	request(handler, "POST", path+"/wake", body, 200, `"state":"awake"`)
	if wakes.Load() != 2 || starts.Load() != 1 {
		t.Fatalf("controller received %d calls and started %d groups", wakes.Load(), starts.Load())
	}
	connection.Docker = &model.DockerConnection{Endpoint: "unix:///different.sock"}
	save(connection)
	request(handler, "GET", path, "", 200, `"configured":false`)
	request(handler, "POST", path+"/wake", body, 409, "not configured")
}

func TestRoutebellMemberScope(t *testing.T) {
	container := func(service string, oneoff bool) dockerapi.ContainerSummary {
		return dockerapi.ContainerSummary{Labels: map[string]string{"com.docker.compose.project": "p", "com.docker.compose.service": service, "com.docker.compose.oneoff": strconv.FormatBool(oneoff)}}
	}
	target := routebellSnapshot{Name: "g", Project: "p", Members: []string{"web"}, State: "asleep", CanWake: true}
	for _, tc := range []struct {
		name       string
		containers []dockerapi.ContainerSummary
		ok         bool
	}{
		{"single", []dockerapi.ContainerSummary{container("web", false)}, true},
		{"one-off", []dockerapi.ContainerSummary{container("web", false), container("web", true)}, true},
		{"scaled", []dockerapi.ContainerSummary{container("web", false), container("web", false)}, false},
		{"additional service", []dockerapi.ContainerSummary{container("web", false), container("db", false)}, false},
		{"missing", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, ok := routebellScopes(tc.containers)["p"].group("g", target, true)
			if ok != tc.ok {
				t.Fatalf("match = %v", ok)
			}
		})
	}
}
