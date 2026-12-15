package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeBackupStatusFixture(t *testing.T, dir, name, contents string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestBackupStatusValidation(t *testing.T) {
	now := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	prefix := `{"name":"vaultwarden","node":"node1","status":"ok"`
	for _, tc := range []struct {
		name    string
		payload string
		valid   bool
		overdue bool
	}{
		{"current", prefix + `,"last_backup":"2026-12-15T10:00:01+00:00"}`, true, false},
		{"overdue boundary", prefix + `,"last_backup":"2026-12-15T10:00:00Z"}`, true, true},
		{"missing dates", prefix + `}`, true, true},
		{"failed", `{"name":"vaultwarden","node":"node1","status":"failed","last_attempt":"2026-12-15T11:55:00Z"}`, true, true},
		{"wrong volume", strings.Replace(prefix, "vaultwarden", "other", 1) + `}`, false, false},
		{"node path", strings.Replace(prefix, "node1", "/root/backup", 1) + `}`, false, false},
		{"unknown state", strings.Replace(prefix, "ok", "success", 1) + `}`, false, false},
		{"duplicate", prefix + `,"status":"failed"}`, false, false},
		{"unknown", prefix + `,"secret":"private"}`, false, false},
		{"non UTC", prefix + `,"last_attempt":"2026-12-15T10:00:00-01:00"}`, false, false},
		{"future", prefix + `,"last_backup":"2026-12-15T12:00:01Z"}`, false, false},
		{"null date", prefix + `,"last_attempt":null}`, false, false},
		{"trailing content", prefix + `}{}`, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			item, ok := parseBackupStatus([]byte(tc.payload), "vaultwarden", now)
			if ok != tc.valid || item.Overdue != tc.overdue {
				t.Fatalf("valid=%v overdue=%v, want %v and %v", ok, item.Overdue, tc.valid, tc.overdue)
			}
		})
	}
}

func TestBackupStatusDirectoryBound(t *testing.T) {
	dir := t.TempDir()
	for i := range maxBackupStatusEntries + 1 {
		writeBackupStatusFixture(t, dir, fmt.Sprintf(".partial-%d", i), "unpublished")
	}
	if items := listBackupStatus(dir, time.Now()); len(items) != 1 || items[0] != (backupStatus{Status: "unavailable"}) {
		t.Fatalf("directory limit: %+v", items)
	}
}

func TestDeploymentsBackupStatus(t *testing.T) {
	f := newDeploymentMoveFixture(t, "")
	list := func(auth bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/api/v1/deployments", nil)
		if auth {
			r.Header.Set("Authorization", "Bearer admin")
		}
		w := httptest.NewRecorder()
		f.s.Handler().ServeHTTP(w, r)
		return w
	}
	if w := list(true); w.Code != http.StatusOK || strings.Contains(w.Body.String(), "backups") {
		t.Fatalf("unconfigured response: %d %s", w.Code, w.Body.String())
	}

	dir := t.TempDir()
	f.s.backupStatusDir = dir
	now := time.Now().UTC()
	writeBackupStatusFixture(t, dir, "vaultwarden.json", fmt.Sprintf(`{"name":"vaultwarden","node":"node1","last_backup":"%s","last_verified":"%s","status":"failed"}`,
		now.Add(-3*time.Hour).Format(time.RFC3339), now.Add(-5*time.Hour).Format(time.RFC3339)))
	writeBackupStatusFixture(t, dir, "invalid.json", `{"name":"invalid","node":"node2","status":"failed","error":"private path"}`)
	writeBackupStatusFixture(t, dir, "oversized.json", strings.Repeat(" ", maxBackupStatusBytes+1))
	writeBackupStatusFixture(t, dir, ".partial", "unpublished")
	if err := os.Symlink(filepath.Join(dir, "vaultwarden.json"), filepath.Join(dir, "alias.json")); err != nil {
		t.Fatal(err)
	}
	if w := list(false); w.Code != http.StatusUnauthorized || strings.Contains(w.Body.String(), "vaultwarden") {
		t.Fatalf("unauthenticated response: %d %s", w.Code, w.Body.String())
	}

	w := list(true)
	var payload struct {
		Deployments []deploymentResponse `json:"deployments"`
		Backups     []backupStatus       `json:"backups"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &payload); w.Code != http.StatusOK || err != nil {
		t.Fatalf("configured response: %d %s (%v)", w.Code, w.Body.String(), err)
	}
	if len(payload.Deployments) != 1 || len(payload.Backups) != 4 || strings.Contains(w.Body.String(), "private path") {
		t.Fatalf("expected deployment and four sanitized backup rows: %s", w.Body.String())
	}
	for i, name := range []string{"alias", "invalid", "oversized"} {
		if payload.Backups[i] != (backupStatus{Name: name, Status: "unavailable"}) {
			t.Fatalf("invalid row: %+v", payload.Backups[i])
		}
	}
	if item := payload.Backups[3]; item.Name != "vaultwarden" || item.Node != "node1" || item.Status != "failed" || !item.Overdue || item.LastVerified == nil {
		t.Fatalf("valid row: %+v", item)
	}
	linkedDir := filepath.Join(t.TempDir(), "linked-status")
	if err := os.Symlink(dir, linkedDir); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{linkedDir, filepath.Join(dir, "missing")} {
		f.s.backupStatusDir = dir
		w := list(true)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"backups":[{"status":"unavailable","overdue":false}]`) || !strings.Contains(w.Body.String(), `"id":"managed"`) {
			t.Fatalf("unavailable directory response: %d %s", w.Code, w.Body.String())
		}
	}
}
