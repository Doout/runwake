package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/store"
)

func openManagedRoutesTestClient(t *testing.T, handler http.HandlerFunc) (*managedRoutesClient, *store.Store, model.Connection) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "rwroute-") //nolint:usetesting // Unix-domain socket paths have a low platform length limit.
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	config := managedRoutesConfig{
		Socket: filepath.Join(dir, "routes.sock"), Prefix: "rw-", Suffix: "apps.example.test",
		PortMin: 18100, PortMax: 18109, Nodes: map[string]string{"saved-source": "source", "other": "other"},
	}
	raw, err := json.Marshal(config)
	if err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(dir, "routes.json")
	if err = os.WriteFile(configPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	state, err := store.Open(t.TempDir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	connection := model.Connection{
		ID: "saved-source", Kind: model.ConnectionDocker, Mode: model.ModeDirect,
		AccessMode: model.AccessManage, Docker: &model.DockerConnection{},
		CreatedAt: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
	}
	if err = state.SaveConnection(connection); err != nil {
		t.Fatal(err)
	}
	if handler != nil {
		socket, listenErr := net.Listen("unix", config.Socket)
		if listenErr != nil {
			t.Fatal(listenErr)
		}
		httpServer := &http.Server{Handler: handler}
		go func() { _ = httpServer.Serve(socket) }()
		t.Cleanup(func() { _ = httpServer.Close() })
	}
	client, err := newManagedRoutesClient(configPath, state)
	if err != nil {
		t.Fatal(err)
	}
	return client, state, connection
}

func TestManagedRoutesClientPinsWritableConnections(t *testing.T) {
	client, state, connection := openManagedRoutesTestClient(t, nil)
	if got := client.hostname("gallery"); got != "rw-gallery.apps.example.test" {
		t.Fatalf("hostname = %q", got)
	}
	for _, app := range []string{"Not-a-slug", "trailing-", "bad.example", strings.Repeat("a", 61)} {
		if got := client.hostname(app); got != "" {
			t.Errorf("hostname(%q) = %q", app, got)
		}
	}
	backend, err := client.backend(connection, 18100)
	if want := (managedRouteBackend{Node: "source", Port: 18100}); err != nil || backend != want {
		t.Fatalf("backend = %+v, %v", backend, err)
	}
	if _, backendErr := client.backend(connection, 18099); backendErr == nil {
		t.Fatal("accepted out-of-range port")
	}
	if got := client.options(state); !reflect.DeepEqual(got.ConnectionIDs, []string{connection.ID}) {
		t.Fatalf("eligible connections = %v", got.ConnectionIDs)
	}
	readOnly := connection
	readOnly.AccessMode = model.AccessReadOnly
	if err = state.SaveConnection(readOnly); err != nil {
		t.Fatal(err)
	}
	if _, backendErr := client.backend(readOnly, 18100); backendErr == nil || len(client.options(state).ConnectionIDs) != 0 {
		t.Fatal("allowed a read-only connection")
	}
	changed := connection
	changed.SSH = &model.SSHConnection{Host: "changed.example.test"}
	if err = state.SaveConnection(changed); err != nil {
		t.Fatal(err)
	}
	if _, backendErr := client.backend(changed, 18100); backendErr == nil || len(client.options(state).ConnectionIDs) != 0 {
		t.Fatal("allowed a changed endpoint")
	}
}

func TestManagedRoutesConfigValidation(t *testing.T) {
	for _, tc := range []struct {
		name, field, value string
	}{
		{"unknown setting", "extra", "true"},
		{"relative socket", "socket", `"routes.sock"`},
		{"bad suffix", "suffix", `"https://apps.example.test"`},
		{"trailing dot", "suffix", `"apps.example.test."`},
		{"bad prefix", "prefix", `"rw-*"`},
		{"empty prefix", "prefix", `""`},
		{"missing nodes", "nodes", `{}`},
		{"duplicate alias", "nodes", `{"a":"node","b":"node"}`},
		{"invalid alias", "nodes", `{"a":"Node_Name"}`},
		{"invalid port range", "port_min", "18110"},
		{"privileged port", "port_min", "443"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			config := map[string]json.RawMessage{
				"socket": json.RawMessage(`"/tmp/routes.sock"`), "suffix": json.RawMessage(`"apps.example.test"`), "prefix": json.RawMessage(`"rw-"`),
				"nodes": json.RawMessage(`{"connection":"node"}`), "port_min": json.RawMessage(`18100`), "port_max": json.RawMessage(`18109`),
			}
			config[tc.field] = json.RawMessage(tc.value)
			raw, err := json.Marshal(config)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "routes.json")
			if err = os.WriteFile(path, raw, 0600); err != nil {
				t.Fatal(err)
			}
			if _, err = readManagedRoutesConfig(path); err == nil {
				t.Fatal("accepted invalid config")
			}
		})
	}
	if client, err := newManagedRoutesClient("", nil); err != nil || client != nil {
		t.Fatalf("disabled client = %v, %v", client, err)
	}
}

func writeManagedRouteTestRecord(w http.ResponseWriter, owner, revision, node string, port int) {
	_ = json.NewEncoder(w).Encode(managedRouteRecord{
		Hostname: "rw-gallery.apps.example.test", Owner: owner, Revision: revision,
		managedRouteBackend: managedRouteBackend{Node: node, Port: port},
	})
}

func TestManagedRouteClientPublishesPinnedBackend(t *testing.T) {
	client, _, connection := openManagedRoutesTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut || r.URL.Path != "/v1/routes/rw-gallery.apps.example.test" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var input struct {
			Owner            string `json:"owner"`
			ExpectedRevision string `json:"expected_revision"`
			Node             string `json:"node"`
			Port             int    `json:"port"`
		}
		if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Owner != "app_gallery" || input.ExpectedRevision != "reserved" || input.Node != "source" || input.Port != 18100 {
			t.Errorf("wrong publication request: %+v, %v", input, err)
		}
		writeManagedRouteTestRecord(w, "app_gallery", "active", "source", 18100)
	})
	backend, err := client.backend(connection, 18100)
	if err != nil {
		t.Fatal(err)
	}
	record, err := client.put(context.Background(), client.hostname("gallery"), "app_gallery", "reserved", backend)
	if err != nil || record.Revision != "active" || record.managedRouteBackend != backend {
		t.Fatalf("publication = %+v, %v", record, err)
	}
}

func TestManagedRouteClientPutRereadsUncertainWrites(t *testing.T) {
	for _, tc := range []struct {
		name            string
		putStatus       int
		getStatus       int
		owner, revision string
		want            error
	}{
		{"read confirms lost reply", 500, 200, "app_gallery", "new", nil},
		{"read confirms completed drain", 409, 200, "app_gallery", "new", nil},
		{"ordinary service unavailable", 409, 503, "", "", errManagedRouteUncertain},
		{"static hostname collision", 409, 409, "", "", errManagedRouteConflict},
		{"revision did not change", 409, 200, "app_gallery", "old", errManagedRouteConflict},
		{"another owner", 409, 200, "app_other", "new", errManagedRouteConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var reads atomic.Int32
			client, _, _ := openManagedRoutesTestClient(t, func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/routes/rw-gallery.apps.example.test" {
					t.Errorf("path = %q", r.URL.Path)
				}
				switch r.Method {
				case http.MethodPut:
					var input struct {
						Owner            string `json:"owner"`
						ExpectedRevision string `json:"expected_revision"`
						Node             string `json:"node"`
						Port             int    `json:"port"`
					}
					if err := json.NewDecoder(r.Body).Decode(&input); err != nil || r.Header.Get("Content-Type") != "application/json" ||
						input.Owner != "app_gallery" || input.ExpectedRevision != "old" || input.Node != "" || input.Port != 0 {
						t.Errorf("wrong suspension request: %+v, %v", input, err)
					}
					w.WriteHeader(tc.putStatus)
				case http.MethodGet:
					reads.Add(1)
					if tc.getStatus == 200 {
						writeManagedRouteTestRecord(w, tc.owner, tc.revision, "", 0)
						return
					}
					w.WriteHeader(tc.getStatus)
				default:
					t.Errorf("unexpected method %q", r.Method)
					w.WriteHeader(http.StatusBadRequest)
				}
			})
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			record, err := client.put(ctx, client.hostname("gallery"), "app_gallery", "old", managedRouteBackend{})
			if !errors.Is(err, tc.want) || (err == nil && record.Revision != "new") {
				t.Fatalf("suspension = %+v, %v, want %v", record, err, tc.want)
			}
			if got := reads.Load(); got != 1 {
				t.Fatalf("ordinary readback used %d GETs, want 1", got)
			}
		})
	}
}

func TestManagedRouteClientWaitsForConfirmedDrain(t *testing.T) {
	for _, tc := range []struct {
		name           string
		cancelOnRead   bool
		reserve        bool
		revision, node string
		port           int
		want           error
	}{
		{name: "settled", revision: "new"},
		{name: "caller cancels", cancelOnRead: true, revision: "new", want: errManagedRouteUncertain},
		{name: "stale revision", revision: "old", want: errManagedRouteConflict},
		{name: "backend still active", revision: "new", node: "source", port: 18100, want: errManagedRouteConflict},
		{name: "initial reservation never polls", reserve: true, revision: "new", want: errManagedRouteUncertain},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			var reads atomic.Int32
			client, _, _ := openManagedRoutesTestClient(t, func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPut {
					http.Error(w, managedRouteDrainingBody, http.StatusConflict)
					return
				}
				if reads.Add(1) == 1 {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = fmt.Fprint(w, managedRouteDrainingBody)
					return
				}
				if tc.cancelOnRead {
					cancel()
					<-r.Context().Done()
					return
				}
				writeManagedRouteTestRecord(w, "app_gallery", tc.revision, tc.node, tc.port)
			})
			expectedRevision := "old"
			if tc.reserve {
				expectedRevision = ""
			}
			record, err := client.put(ctx, client.hostname("gallery"), "app_gallery", expectedRevision, managedRouteBackend{})
			if !errors.Is(err, tc.want) || (err == nil && record.Revision != "new") {
				t.Fatalf("suspension = %+v, %v, want %v", record, err, tc.want)
			}
			wantReads := int32(2)
			if tc.reserve {
				wantReads = 1
			}
			if got := reads.Load(); got != wantReads {
				t.Fatalf("readback used %d GETs, want %d", got, wantReads)
			}
		})
	}
}

func TestManagedRouteClientHonorsDrainDeadline(t *testing.T) {
	var reads atomic.Int32
	client, _, _ := openManagedRoutesTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			w.WriteHeader(http.StatusConflict)
			return
		}
		reads.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = fmt.Fprint(w, managedRouteDrainingBody)
	})
	ctx, cancel := context.WithTimeout(context.Background(), 3*managedRouteDrainPoll)
	defer cancel()
	_, err := client.put(ctx, client.hostname("gallery"), "app_gallery", "old", managedRouteBackend{})
	if !errors.Is(err, errManagedRouteUncertain) || !errors.Is(ctx.Err(), context.DeadlineExceeded) || reads.Load() < 2 {
		t.Fatalf("did not wait within the caller deadline: %d reads, %v, %v", reads.Load(), ctx.Err(), err)
	}
}

func TestManagedRouteClientRejectsIncompleteResponses(t *testing.T) {
	client, _, _ := openManagedRoutesTestClient(t, func(w http.ResponseWriter, _ *http.Request) {
		// Missing node and port must never be interpreted as settled maintenance.
		_, _ = fmt.Fprint(w, `{"hostname":"rw-gallery.apps.example.test","owner":"app_gallery","revision":"new"}`)
	})
	if _, err := client.put(context.Background(), client.hostname("gallery"), "app_gallery", "old", managedRouteBackend{}); !errors.Is(err, errManagedRouteUncertain) {
		t.Fatalf("incomplete suspension response = %v", err)
	}
	if _, err := client.get(context.Background(), "existing.apps.example.test"); !errors.Is(err, errManagedRouteConflict) {
		t.Fatalf("GET outside managed prefix = %v", err)
	}
}

func TestManagedRouteClientDeleteRereadsMissingHost(t *testing.T) {
	client, _, _ := openManagedRoutesTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			var input struct {
				Owner            string `json:"owner"`
				ExpectedRevision string `json:"expected_revision"`
			}
			if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Owner != "app_gallery" || input.ExpectedRevision != "old" {
				t.Errorf("wrong release request: %+v, %v", input, err)
			}
			w.WriteHeader(http.StatusConflict)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	})
	if err := client.delete(context.Background(), client.hostname("gallery"), "app_gallery", "old"); err != nil {
		t.Fatalf("missing after release = %v", err)
	}
}
