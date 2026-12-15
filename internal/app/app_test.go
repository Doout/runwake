package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/store"
)

func TestStartBootstrapsAdminFromFileOnce(t *testing.T) {
	clearBootstrapEnv(t)
	t.Setenv("RUNWAKE_ADMIN_USERNAME", "operator")
	t.Setenv("RUNWAKE_ADMIN_PASSWORD", " \t")
	t.Setenv("RUNWAKE_ADMIN_PASSWORD_FILE", filepath.Join(t.TempDir(), "password"))
	const password = " test-admin-password "
	if err := os.WriteFile(os.Getenv("RUNWAKE_ADMIN_PASSWORD_FILE"), []byte(password+"\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	config := ServerConfig{Listen: "127.0.0.1:0", DataDir: t.TempDir()}
	startAndStop := func() {
		t.Helper()
		running, err := Start(context.Background(), config)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := running.Shutdown(ctx); err != nil {
			t.Fatal(err)
		}
	}
	startAndStop()
	t.Setenv("RUNWAKE_ADMIN_USERNAME", "other-operator")
	t.Setenv("RUNWAKE_ADMIN_PASSWORD", "different-test-password")
	t.Setenv("RUNWAKE_ADMIN_PASSWORD_FILE", filepath.Join(t.TempDir(), "missing"))
	startAndStop()

	admin, err := store.OpenAdminStore(config.DataDir)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := admin.Authenticate("operator", password); err != nil || !ok {
		t.Fatalf("initial admin did not persist: authenticated=%t, err=%v", ok, err)
	}
	if ok, err := admin.Authenticate("operator", strings.TrimSpace(password)); err != nil || ok {
		t.Fatalf("trimmed password was accepted: authenticated=%t, err=%v", ok, err)
	}
	if ok, err := admin.Authenticate("other-operator", "different-test-password"); err != nil || ok {
		t.Fatalf("restart changed the admin: authenticated=%t, err=%v", ok, err)
	}
}

func TestBootstrapAdminIgnoresBlankPasswordFilePath(t *testing.T) {
	clearBootstrapEnv(t)
	const password = " test-admin-password "
	t.Setenv("RUNWAKE_ADMIN_USERNAME", "operator")
	t.Setenv("RUNWAKE_ADMIN_PASSWORD", password)
	t.Setenv("RUNWAKE_ADMIN_PASSWORD_FILE", " \t")
	admin, err := store.OpenAdminStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := bootstrapAdmin(admin); err != nil {
		t.Fatal(err)
	}
	if ok, err := admin.Authenticate("operator", password); err != nil || !ok {
		t.Fatalf("exact password was rejected: authenticated=%t, err=%v", ok, err)
	}
	if ok, err := admin.Authenticate("operator", strings.TrimSpace(password)); err != nil || ok {
		t.Fatalf("trimmed password was accepted: authenticated=%t, err=%v", ok, err)
	}
}

func TestStartOffersInteractiveAdminSetupWithIncompleteBootstrap(t *testing.T) {
	const (
		usernameEnv = "RUNWAKE_ADMIN_USERNAME"
		passwordEnv = "RUNWAKE_ADMIN_PASSWORD"
		fileEnv     = "RUNWAKE_ADMIN_PASSWORD_FILE"
		token       = "test-api-token"
	)
	secretPath := filepath.Join(t.TempDir(), "password")
	if err := os.WriteFile(secretPath, []byte("\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	missingPath := filepath.Join(t.TempDir(), "missing")
	cases := map[string]map[string]string{
		"unset":                   {},
		"username only":           {usernameEnv: "operator"},
		"password only":           {passwordEnv: "test-admin-password"},
		"empty username":          {usernameEnv: "", passwordEnv: "test-admin-password"},
		"blank username":          {usernameEnv: " \t", passwordEnv: "test-admin-password", fileEnv: missingPath},
		"no username with file":   {fileEnv: missingPath},
		"empty password":          {usernameEnv: "operator", passwordEnv: ""},
		"blank password":          {usernameEnv: "operator", passwordEnv: strings.Repeat(" ", 12)},
		"empty password filepath": {usernameEnv: "operator", fileEnv: ""},
		"newline-only secret":     {usernameEnv: "operator", fileEnv: secretPath},
	}
	for name, variables := range cases {
		t.Run(name, func(t *testing.T) {
			clearBootstrapEnv(t)
			for key, value := range variables {
				t.Setenv(key, value)
			}
			running, err := Start(context.Background(), ServerConfig{
				Listen:    "127.0.0.1:0",
				DataDir:   t.TempDir(),
				AuthToken: token,
				Logger:    slog.New(slog.NewTextHandler(io.Discard, nil)),
			})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				if shutdownErr := running.Shutdown(ctx); shutdownErr != nil {
					t.Error(shutdownErr)
				}
			})
			requestCtx, cancelRequest := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancelRequest()
			request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, running.URL+"/api/v1/auth/status", nil)
			if err != nil {
				t.Fatal(err)
			}
			response, err := http.DefaultClient.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = response.Body.Close() }()
			var status struct {
				SetupRequired      bool `json:"setup_required"`
				SetupTokenRequired bool `json:"setup_token_required"`
				Authenticated      bool `json:"authenticated"`
			}
			if err := json.NewDecoder(response.Body).Decode(&status); err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != http.StatusOK || !status.SetupRequired || !status.SetupTokenRequired || status.Authenticated {
				t.Fatalf("unexpected auth status: code=%d, status=%+v", response.StatusCode, status)
			}
		})
	}
}

func TestStartRejectsInvalidAdminBootstrap(t *testing.T) {
	const password = "test-admin-password"
	missingPath := filepath.Join(t.TempDir(), "missing")
	cases := map[string]struct {
		variables map[string]string
		errorText string
	}{
		"invalid username": {map[string]string{"RUNWAKE_ADMIN_USERNAME": " operator", "RUNWAKE_ADMIN_PASSWORD": password}, "username must be"},
		"invalid password": {map[string]string{"RUNWAKE_ADMIN_USERNAME": "operator", "RUNWAKE_ADMIN_PASSWORD": "too-short"}, "password must be"},
		"unreadable file":  {map[string]string{"RUNWAKE_ADMIN_USERNAME": "operator", "RUNWAKE_ADMIN_PASSWORD_FILE": missingPath}, "could not open RUNWAKE_ADMIN_PASSWORD_FILE"},
		"ambiguous source": {map[string]string{"RUNWAKE_ADMIN_USERNAME": "operator", "RUNWAKE_ADMIN_PASSWORD": password, "RUNWAKE_ADMIN_PASSWORD_FILE": missingPath}, "accepts only one of"},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			clearBootstrapEnv(t)
			for key, value := range tc.variables {
				t.Setenv(key, value)
			}
			config := ServerConfig{Listen: "127.0.0.1:0", DataDir: t.TempDir()}
			running, err := Start(context.Background(), config)
			if running != nil {
				ctx, cancel := context.WithTimeout(context.Background(), time.Second)
				defer cancel()
				_ = running.Shutdown(ctx)
				t.Fatal("startup exposed a server with invalid bootstrap settings")
			}
			if err == nil || !strings.Contains(err.Error(), tc.errorText) {
				t.Fatalf("expected startup error containing %q, got %v", tc.errorText, err)
			}
			if strings.Contains(err.Error(), password) || strings.Contains(err.Error(), "too-short") {
				t.Fatal("startup error exposed a password")
			}
		})
	}
}

func clearBootstrapEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{"RUNWAKE_ADMIN_USERNAME", "RUNWAKE_ADMIN_PASSWORD", "RUNWAKE_ADMIN_PASSWORD_FILE"} {
		t.Setenv(key, "")
		if err := os.Unsetenv(key); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAutoConnectLocalDockerUsesFirstReachableEngine(t *testing.T) {
	state, err := store.Open(t.TempDir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	socketDir, err := os.MkdirTemp("/tmp", "runwake-app-test-") //nolint:usetesting // Unix-domain socket paths have a low platform length limit.
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(socketDir) })
	socket := filepath.Join(socketDir, "docker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	engine := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/version" {
			http.NotFound(w, r)
			return
		}
		_, _ = io.WriteString(w, `{"Version":"29.6.1","ApiVersion":"1.55"}`)
	})}
	go func() { _ = engine.Serve(listener) }()
	t.Cleanup(func() {
		_ = engine.Shutdown(context.Background())
	})

	endpoint := "unix://" + socket
	autoConnectLocalDocker(
		context.Background(),
		state,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		[]string{"unix:///does/not/exist.sock", endpoint},
	)
	connections := state.ListConnections()
	if len(connections) != 1 {
		t.Fatalf("connections = %#v", connections)
	}
	connection := connections[0]
	if connection.Name != "Local Docker" || connection.Kind != model.ConnectionDocker || connection.Mode != model.ModeDirect || connection.Docker == nil || connection.Docker.Endpoint != endpoint {
		t.Fatalf("unexpected connection: %#v", connection)
	}
}

func TestAutoConnectLocalDockerDoesNotAlterConfiguredProfile(t *testing.T) {
	state, err := store.Open(t.TempDir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	existing := model.Connection{ID: "cluster", Name: "Existing cluster", Kind: model.ConnectionKubernetes, Mode: model.ModeDirect}
	if err := state.SaveConnection(existing); err != nil {
		t.Fatal(err)
	}
	autoConnectLocalDocker(
		context.Background(),
		state,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		[]string{"unix:///var/run/docker.sock"},
	)
	connections := state.ListConnections()
	if len(connections) != 1 || connections[0].ID != existing.ID {
		t.Fatalf("configured profile changed: %#v", connections)
	}
}

func TestShutdownCancelsServerRequestContext(t *testing.T) {
	clearBootstrapEnv(t)
	running, err := Start(context.Background(), ServerConfig{
		Listen:      "127.0.0.1:0",
		DataDir:     t.TempDir(),
		OpenBrowser: false,
		Logger:      slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}

	requestContext := running.HTTP.BaseContext(running.Listener)
	shutdownCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := running.Shutdown(shutdownCtx); err != nil {
		t.Fatal(err)
	}

	select {
	case <-requestContext.Done():
	case <-time.After(100 * time.Millisecond):
		t.Fatal("server request context remained active after shutdown")
	}
}

func TestStartExposesInvestigationsFeatureFlag(t *testing.T) {
	clearBootstrapEnv(t)
	t.Setenv("RUNWAKE_ADMIN_USERNAME", "operator")
	t.Setenv("RUNWAKE_ADMIN_PASSWORD", "test-admin-password")
	running, err := Start(context.Background(), ServerConfig{
		Listen:                "127.0.0.1:0",
		DataDir:               t.TempDir(),
		AuthToken:             "test-api-token",
		InvestigationsEnabled: true,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		_ = running.Shutdown(shutdownCtx)
	})

	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, running.URL+"/api/v1/meta", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer test-api-token")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	var result struct {
		Features map[string]bool `json:"features"`
	}
	if err := json.NewDecoder(response.Body).Decode(&result); err != nil {
		t.Fatal(err)
	}
	if !result.Features["investigations"] {
		t.Fatalf("unexpected features: %#v", result.Features)
	}
}

func TestStartEnablesStorageFromEnvironment(t *testing.T) {
	clearBootstrapEnv(t)
	t.Setenv("RUNWAKE_ADMIN_USERNAME", "operator")
	t.Setenv("RUNWAKE_ADMIN_PASSWORD", "storage-test-password")
	t.Setenv("RUNWAKE_STORAGE_SOCKET", filepath.Join(t.TempDir(), "offline.sock"))
	running, err := Start(context.Background(), ServerConfig{
		Listen:    "127.0.0.1:0",
		DataDir:   t.TempDir(),
		AuthToken: "test-storage-token",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if shutdownErr := running.Shutdown(ctx); shutdownErr != nil {
			t.Error(shutdownErr)
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, running.URL+"/api/v1/storage", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer test-storage-token")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected configured but offline controller, got %d", response.StatusCode)
	}
}
