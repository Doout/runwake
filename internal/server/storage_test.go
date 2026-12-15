package server

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/Doout/runwake/internal/storage"
)

func TestNewStorageClient(t *testing.T) {
	if client, err := newStorageClient(""); client != nil || err != nil {
		t.Fatalf("empty socket: client=%v, err=%v", client, err)
	}
	for _, socket := range []string{"relative.sock", "unix:///absolute.sock", "/invalid\x00.sock"} {
		if client, err := newStorageClient(socket); client != nil || err == nil {
			t.Fatalf("accepted invalid socket %q", socket)
		}
	}
}

func storageRequest(s *Server, method, path, body, token, origin, contentType string, cookie *http.Cookie) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	if contentType != "" {
		r.Header.Set("Content-Type", contentType)
	}
	if cookie != nil {
		r.AddCookie(cookie)
	}
	r.Header.Set("X-Caller-Secret", "must not be forwarded")
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w
}

func TestStorageProxy(t *testing.T) {
	s, _, _, _ := newTestServer(t, "admin")
	const (
		origin = "http://example.com"
		path   = "/api/v1/storage"
		body   = `{"action":"backup","name":"vaultwarden"}`
	)
	var calls atomic.Int32
	var upstreamStatus atomic.Int32
	dir, err := os.MkdirTemp("/tmp", "runwake-storage-") //nolint:usetesting // Unix-socket paths have platform-specific length limits.
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	socket := filepath.Join(dir, "broker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	broker := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.URL.RequestURI() != "/v1/storage" || r.Host != "storage" {
			t.Errorf("unexpected upstream target: %s %s", r.Host, r.URL)
		}
		for _, header := range []string{"Authorization", "Cookie", "Origin", "X-Caller-Secret"} {
			if r.Header.Get(header) != "" {
				t.Errorf("forwarded private header %s", header)
			}
		}
		if r.Method == http.MethodPost {
			var action storage.Action
			if decodeErr := json.NewDecoder(r.Body).Decode(&action); decodeErr != nil || action != (storage.Action{Action: "backup", Name: "vaultwarden"}) {
				t.Errorf("unexpected controller payload: %+v, %v", action, decodeErr)
			}
			if r.Header.Get("Content-Type") != "application/json" {
				t.Error("missing upstream JSON content type")
			}
		}
		if status := int(upstreamStatus.Load()); status != 0 {
			w.Header().Set("Location", "/private")
			w.Header().Set("Set-Cookie", "broker_secret=hidden")
			w.WriteHeader(status)
			_, _ = w.Write([]byte(`{"error":"/private/controller/detail"}`))
			return
		}
		status := http.StatusOK
		if r.Method == http.MethodPost {
			status = http.StatusAccepted
		}
		writeJSON(w, status, storage.Snapshot{Nodes: []storage.Node{{ID: "node1", Label: "Node 1"}}, Volumes: []storage.Volume{}})
	})}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = broker.Serve(listener)
	}()
	t.Cleanup(func() {
		_ = broker.Close()
		<-done
	})

	storageClient, err := newStorageClient(socket)
	if err != nil {
		t.Fatal(err)
	}
	s.storageClient = storageClient

	w := storageRequest(s, http.MethodPost, path, body, "admin", origin, "application/json", nil)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("setup required: %d %s", w.Code, w.Body.String())
	}
	if createErr := s.auth.admin.Create("operator", "storage-test-password"); createErr != nil {
		t.Fatal(createErr)
	}
	w = storageRequest(s, http.MethodPost, path, body, "", origin, "application/json", nil)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("missing credentials: %d %s", w.Code, w.Body.String())
	}

	for _, tc := range []struct {
		name, origin, contentType, body string
		status                          int
	}{
		{"cross-origin", "http://elsewhere.example", "application/json", body, http.StatusForbidden},
		{"no origin", "", "application/json", body, http.StatusForbidden},
		{"not JSON", origin, "text/plain", body, http.StatusUnsupportedMediaType},
		{"unknown field", origin, "application/json", `{"action":"backup","name":"vaultwarden","command":"arbitrary"}`, http.StatusBadRequest},
		{"unknown action", origin, "application/json", `{"action":"delete","name":"vaultwarden"}`, http.StatusBadRequest},
		{"unsafe name", origin, "application/json", `{"action":"backup","name":"../vaultwarden"}`, http.StatusBadRequest},
		{"trailing JSON", origin, "application/json", body + "{}", http.StatusBadRequest},
		{"oversized", origin, "application/json", body + strings.Repeat(" ", maxStorageRequest), http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := storageRequest(s, http.MethodPost, path, tc.body, "admin", tc.origin, tc.contentType, nil)
			if response.Code != tc.status {
				t.Fatalf("got %d %s, want %d", response.Code, response.Body.String(), tc.status)
			}
		})
	}
	if calls.Load() != 0 {
		t.Fatalf("invalid requests reached the controller: %d", calls.Load())
	}

	w = storageRequest(s, http.MethodPost, "/api/v1/auth/login", `{"username":"operator","password":"storage-test-password"}`, "", origin, "application/json", nil)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != sessionCookie {
		t.Fatalf("login failed: %d %s", w.Code, w.Body.String())
	}
	s.backupStatusDir = t.TempDir()
	writeBackupStatusFixture(t, s.backupStatusDir, "vaultwarden.json", `{"name":"vaultwarden","node":"node1","status":"ok","last_backup":"2020-01-01T00:00:00Z"}`)
	for _, tc := range []struct {
		method, body string
		status       int
	}{
		{http.MethodGet, "", http.StatusOK},
		{http.MethodPost, body, http.StatusAccepted},
	} {
		w = storageRequest(s, tc.method, path+"?not_forwarded=1", tc.body, "", origin, "application/json; charset=utf-8", cookies[0])
		var result storageResponse
		if w.Code != tc.status || json.Unmarshal(w.Body.Bytes(), &result) != nil || len(result.Nodes) != 1 ||
			result.Nodes[0].ID != "node1" || result.Volumes == nil || len(result.Backups) != 1 || result.Backups[0].LastBackup == nil {
			t.Fatalf("%s: unexpected storage response %d %s", tc.method, w.Code, w.Body.String())
		}
	}

	for _, tc := range []struct{ upstream, expected int }{
		{http.StatusBadRequest, http.StatusBadRequest},
		{http.StatusConflict, http.StatusConflict},
		{http.StatusServiceUnavailable, http.StatusServiceUnavailable},
		{http.StatusInternalServerError, http.StatusBadGateway},
		{http.StatusTemporaryRedirect, http.StatusBadGateway},
		{http.StatusAccepted, http.StatusBadGateway},
	} {
		upstreamStatus.Store(int32(tc.upstream))
		w = storageRequest(s, http.MethodPost, path, body, "admin", origin, "application/json", nil)
		if w.Code != tc.expected || w.Header().Get("Location") != "" || w.Header().Get("Set-Cookie") != "" || strings.Contains(w.Body.String(), "/private") {
			t.Fatalf("unsanitized response to %d: %d %s", tc.upstream, w.Code, w.Body.String())
		}
	}

	if err := broker.Close(); err != nil {
		t.Fatal(err)
	}
	w = storageRequest(s, http.MethodGet, path, "", "admin", "", "", nil)
	if w.Code != http.StatusServiceUnavailable || strings.Contains(w.Body.String(), socket) {
		t.Fatalf("offline controller: %d %s", w.Code, w.Body.String())
	}
}

func TestStorageCapabilityIsOptIn(t *testing.T) {
	s, _, _, _ := newTestServer(t, "")
	if err := s.auth.admin.Create("operator", "storage-test-password"); err != nil {
		t.Fatal(err)
	}
	const origin = "http://example.com"
	w := storageRequest(s, http.MethodPost, "/api/v1/auth/login", `{"username":"operator","password":"storage-test-password"}`, "", origin, "application/json", nil)
	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("login failed: %d %s", w.Code, w.Body.String())
	}
	for _, method := range []string{http.MethodGet, http.MethodPost} {
		w = storageRequest(s, method, "/api/v1/storage", "", "", origin, "application/json", cookies[0])
		if w.Code != http.StatusNotFound {
			t.Fatalf("unconfigured %s: %d %s", method, w.Code, w.Body.String())
		}
	}
	w = storageRequest(s, http.MethodGet, "/api/v1/deployments", "", "", "", "", cookies[0])
	if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "storage_enabled") {
		t.Fatalf("unconfigured deployments: %d %s", w.Code, w.Body.String())
	}

	client, err := newStorageClient(filepath.Join(t.TempDir(), "offline.sock"))
	if err != nil {
		t.Fatal(err)
	}
	s.storageClient = client
	w = storageRequest(s, http.MethodGet, "/api/v1/deployments", "", "", "", "", cookies[0])
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"storage_enabled":true`) {
		t.Fatalf("configured deployments: %d %s", w.Code, w.Body.String())
	}
	w = storageRequest(s, http.MethodPost, "/api/v1/storage", `{"action":"backup","name":"vaultwarden"}`, "", origin, "application/json", nil)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("empty token allowed access: %d %s", w.Code, w.Body.String())
	}
}
