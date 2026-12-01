package server

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/store"
)

func TestScheduledUpdateHistoryReadAPI(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	const path = "/api/v1/docker/update-history"
	read := func(handler http.Handler, query string, want int) store.ScheduledUpdateHistoryPage {
		t.Helper()
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path+query, nil))
		if w.Code != want {
			t.Fatalf("%s: got HTTP %d, want %d: %s", query, w.Code, want, w.Body)
		}
		var page store.ScheduledUpdateHistoryPage
		if want == http.StatusOK {
			if got := w.Header().Get("Cache-Control"); got != "no-store" {
				t.Fatalf("history response cache control is %q", got)
			}
			if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
				t.Fatal(err)
			}
			if page.Attempts == nil {
				t.Fatal("history must return an attempts array")
			}
		}
		return page
	}

	h := signedInHandler(t, s)
	read(s.Handler(), "", http.StatusUnauthorized)
	if page := read(h, "", http.StatusOK); len(page.Attempts) != 0 {
		t.Fatalf("empty history: %+v", page)
	}

	outcomes := []store.ScheduledUpdateOutcome{
		store.ScheduledUpdateUpdated, store.ScheduledUpdateFailed, store.ScheduledUpdateRolledBack,
		store.ScheduledUpdateIncomplete, store.ScheduledUpdateInterrupted, store.ScheduledUpdateRunning,
	}
	first := model.Connection{ID: "first", Name: "First", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage}
	second := first
	second.ID, second.Name = "second", "Second"
	for _, connection := range []model.Connection{first, second} {
		if err := state.SaveConnection(connection); err != nil {
			t.Fatal(err)
		}
	}
	first, _ = state.GetConnection(first.ID)
	second, _ = state.GetConnection(second.ID)
	for i, outcome := range outcomes {
		connection := first
		if i%2 == 1 {
			connection = second
		}
		attempt := store.ScheduledUpdateAttempt{ContainerID: string(outcome)}
		if outcome == store.ScheduledUpdateFailed || outcome == store.ScheduledUpdateInterrupted {
			attempt.Trigger = store.UpdateTriggerManual
		}
		id, err := state.StartScheduledUpdateAttempt(connection, attempt)
		if err != nil {
			t.Fatal(err)
		}
		if outcome != store.ScheduledUpdateRunning {
			if err := state.FinishScheduledUpdateAttempt(id, store.ScheduledUpdateCompletion{Outcome: outcome}); err != nil {
				t.Fatal(err)
			}
		}
	}
	filtered := read(h, "?failures_only=true&limit=2", http.StatusOK)
	if len(filtered.Attempts) != 2 || filtered.NextCursor == "" ||
		filtered.Attempts[0].Outcome != store.ScheduledUpdateInterrupted ||
		filtered.Attempts[1].Outcome != store.ScheduledUpdateIncomplete {
		t.Fatalf("first failures page: %+v", filtered)
	}
	last := filtered.Attempts[1]
	legacyCursor, err := json.Marshal(struct {
		StartedAt    time.Time `json:"at"`
		ID           string    `json:"id"`
		FailuresOnly bool      `json:"failures_only"`
	}{last.StartedAt, last.ID, true})
	if err != nil {
		t.Fatal(err)
	}
	legacyNext := "&cursor=" + base64.RawURLEncoding.EncodeToString(legacyCursor)
	next := "&cursor=" + url.QueryEscape(filtered.NextCursor)
	filtered = read(h, "?failures_only=true&limit=2"+next, http.StatusOK)
	if len(filtered.Attempts) != 2 || filtered.NextCursor != "" ||
		filtered.Attempts[0].Outcome != store.ScheduledUpdateRolledBack ||
		filtered.Attempts[1].Outcome != store.ScheduledUpdateFailed {
		t.Fatalf("second failures page: %+v", filtered)
	}
	read(h, "?failures_only=false"+next, http.StatusBadRequest)
	read(h, "?cursor=invalid", http.StatusBadRequest)
	read(h, "?limit=101", http.StatusBadRequest)
	read(h, "?limit=0", http.StatusBadRequest)
	read(h, "?failures_only=invalid", http.StatusBadRequest)
	read(h, "?connection_id=missing", http.StatusNotFound)
	read(h, "?trigger=all", http.StatusBadRequest)

	if page := read(h, "?trigger=&failures_only=true&limit=2"+legacyNext, http.StatusOK); len(page.Attempts) != 2 {
		t.Fatalf("empty trigger with legacy cursor: %+v", page)
	}
	read(h, "?trigger=manual&failures_only=true&limit=2"+legacyNext, http.StatusBadRequest)

	manual := read(h, "?trigger=manual&limit=1", http.StatusOK)
	if len(manual.Attempts) != 1 || manual.NextCursor == "" ||
		manual.Attempts[0].Trigger != store.UpdateTriggerManual || manual.Attempts[0].Outcome != store.ScheduledUpdateInterrupted {
		t.Fatalf("first manual page: %+v", manual)
	}
	manualCursor := "&cursor=" + url.QueryEscape(manual.NextCursor)
	manual = read(h, "?trigger=manual&limit=1"+manualCursor, http.StatusOK)
	if len(manual.Attempts) != 1 || manual.NextCursor != "" ||
		manual.Attempts[0].Trigger != store.UpdateTriggerManual || manual.Attempts[0].Outcome != store.ScheduledUpdateFailed {
		t.Fatalf("second manual page: %+v", manual)
	}
	read(h, "?trigger=automatic"+manualCursor, http.StatusBadRequest)
	read(h, "?trigger="+manualCursor, http.StatusBadRequest)

	automaticFailures := read(h, "?trigger=automatic&failures_only=true&connection_id=first&limit=1", http.StatusOK)
	if len(automaticFailures.Attempts) != 1 || automaticFailures.NextCursor != "" ||
		automaticFailures.Attempts[0].ConnectionID != first.ID || automaticFailures.Attempts[0].Trigger != store.UpdateTriggerAutomatic ||
		automaticFailures.Attempts[0].Outcome != store.ScheduledUpdateRolledBack {
		t.Fatalf("automatic failures for first connection: %+v", automaticFailures)
	}

	oneConnection := read(h, "?connection_id=first", http.StatusOK)
	if len(oneConnection.Attempts) != 3 {
		t.Fatalf("connection history: %+v", oneConnection)
	}
	for _, entry := range oneConnection.Attempts {
		if entry.ConnectionID != first.ID || !entry.ConnectionCurrent {
			t.Fatalf("filtered history mixed connections: %+v", entry)
		}
	}

	if err := state.DeleteConnection(first.ID); err != nil {
		t.Fatal(err)
	}
	all := read(h, "", http.StatusOK)
	if len(all.Attempts) != len(outcomes) {
		t.Fatalf("deleting connection removed audit history: %+v", all)
	}
	for _, entry := range all.Attempts {
		if entry.ConnectionCurrent != (entry.ConnectionID == second.ID) {
			t.Fatalf("incorrect navigation scope: %+v", entry)
		}
	}
}
