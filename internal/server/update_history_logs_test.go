package server

import (
	"strings"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/store"
)

func TestScheduledUpdateLogScope(t *testing.T) {
	original, replacement := strings.Repeat("a", 64), strings.Repeat("b", 64)
	finished := time.Unix(1700000000, 0)
	entry := store.ScheduledUpdateHistoryEntry{ScheduledUpdateAttempt: store.ScheduledUpdateAttempt{ContainerID: original, StartedAt: finished.Add(-time.Minute)}, ScheduledUpdateCompletion: store.ScheduledUpdateCompletion{Outcome: store.ScheduledUpdateUpdated, ReplacementContainerID: replacement, FinishedAt: &finished}}
	for _, tc := range []struct {
		outcome store.ScheduledUpdateOutcome
		want    string
	}{{store.ScheduledUpdateUpdated, replacement}, {store.ScheduledUpdateRolledBack, original}, {store.ScheduledUpdateFailed, original}, {store.ScheduledUpdateIncomplete, original}} {
		entry.Outcome = tc.outcome
		req := model.StreamRequest{Name: "same-name-recreated", Container: "other", Events: true}
		if !scopeScheduledUpdateLogs(&req, entry) || req.Name != tc.want || req.ExpectedRuntimeUID != tc.want || req.Container != "" || req.Events || req.LogSince != finished.Add(-2*time.Minute).Unix() || req.LogUntil != finished.Add(2*time.Minute).Unix() {
			t.Fatalf("%s: %+v", tc.outcome, req)
		}
	}
	entry.Outcome, entry.ReplacementContainerID = store.ScheduledUpdateUpdated, ""
	if scopeScheduledUpdateLogs(&model.StreamRequest{}, entry) {
		t.Fatal("missing replacement must not use original")
	}
}
