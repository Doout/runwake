package store

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/model"
)

func newHistoryTestStore(t *testing.T) (*Store, model.Connection) {
	t.Helper()
	state, err := Open(t.TempDir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	connection := model.Connection{
		ID: "first", Name: "First Docker", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage,
		Docker: &model.DockerConnection{Endpoint: "unix:///tmp/first.sock"},
	}
	if err := state.SaveConnection(connection); err != nil {
		t.Fatal(err)
	}
	connection, _ = state.GetConnection(connection.ID)
	return state, connection
}

func TestScheduledUpdateHistorySurvivesRestartAndTracksTarget(t *testing.T) {
	state, first := newHistoryTestStore(t)
	started := ScheduledUpdateAttempt{
		WorkloadName: "web", ContainerID: "first-container", ComposeProject: "services", Reference: "registry.example/team/web:stable",
		PreviousDigest: "sha256:old", PreviousDigestType: "docker_image_id", AttemptedDigest: "sha256:new", AttemptedDigestType: "oci_config_digest",
	}
	id, startErr := state.StartScheduledUpdateAttempt(first, started)
	if startErr != nil {
		t.Fatal(startErr)
	}
	if _, err := state.StartScheduledUpdateAttempt(first, started); !errors.Is(err, ErrScheduledUpdatePending) {
		t.Fatalf("running attempt can be duplicated: %v", err)
	}
	if entry, target, err := state.GetScheduledUpdateAttempt(id); err != nil || entry.Outcome != ScheduledUpdateRunning || target.ID != first.ID {
		t.Fatalf("started entry: %+v, %q, %v", entry, target.ID, err)
	}

	completion := ScheduledUpdateCompletion{Outcome: ScheduledUpdateUpdated, ReplacementContainerID: "replacement"}
	if err := state.FinishScheduledUpdateAttempt(id, completion); err != nil {
		t.Fatal(err)
	}
	if err := state.FinishScheduledUpdateAttempt(id, completion); err != nil {
		t.Fatalf("could not retry identical completion: %v", err)
	}
	if err := state.FinishScheduledUpdateAttempt(id, ScheduledUpdateCompletion{Outcome: ScheduledUpdateFailed}); err == nil {
		t.Fatal("changed completed outcome")
	}
	interrupted, startErr := state.StartScheduledUpdateAttempt(first, started)
	if startErr != nil {
		t.Fatal(startErr)
	}

	reopened, openErr := Open(state.Dir(), model.DefaultSettings())
	if openErr != nil {
		t.Fatal(openErr)
	}
	page, readErr := reopened.ScheduledUpdateHistory(ScheduledUpdateHistoryQuery{})
	if readErr != nil || len(page.Attempts) != 2 {
		t.Fatalf("reopened history: %+v, %v", page, readErr)
	}
	active, complete := page.Attempts[0], page.Attempts[1]
	if active.ID != interrupted || active.Outcome != ScheduledUpdateInterrupted || active.FinishedAt != nil {
		t.Fatalf("restart did not identify interruption: %+v", active)
	}
	if complete.ID != id || complete.Outcome != ScheduledUpdateUpdated || complete.FinishedAt == nil ||
		complete.FinishedAt.Before(complete.StartedAt) || !complete.ConnectionCurrent ||
		complete.ReplacementContainerID != completion.ReplacementContainerID || complete.WorkloadName != started.WorkloadName ||
		complete.ComposeProject != started.ComposeProject || complete.Reference != started.Reference ||
		complete.PreviousDigest != started.PreviousDigest || complete.PreviousDigestType != started.PreviousDigestType ||
		complete.AttemptedDigest != started.AttemptedDigest || complete.AttemptedDigestType != started.AttemptedDigestType {
		t.Fatalf("completed data did not survive restart: %+v", complete)
	}

	first.Name = "Renamed"
	if err := reopened.SaveConnection(first); err != nil {
		t.Fatal(err)
	}
	entry, target, readErr := reopened.GetScheduledUpdateAttempt(id)
	if readErr != nil || !entry.ConnectionCurrent || entry.ConnectionName != "First Docker" || target.Name != first.Name {
		t.Fatalf("rename changed history target or display snapshot: %+v, %q, %v", entry, target.Name, readErr)
	}
	stale, _ := reopened.GetConnection(first.ID)
	first.Docker.Endpoint = "unix:///tmp/repurposed.sock"
	if err := reopened.SaveConnection(first); err != nil {
		t.Fatal(err)
	}
	if _, err := reopened.StartScheduledUpdateAttempt(stale, started); !errors.Is(err, ErrAutoUpdateConnectionChanged) {
		t.Fatalf("start accepted stale target: %v", err)
	}
	entry, target, readErr = reopened.GetScheduledUpdateAttempt(id)
	if readErr != nil || entry.ConnectionCurrent || target.ID != "" {
		t.Fatalf("repointed connection resolved to old history: %+v, %q, %v", entry, target.ID, readErr)
	}
	page, readErr = reopened.ScheduledUpdateHistory(ScheduledUpdateHistoryQuery{ConnectionID: stale.ID})
	if readErr != nil || len(page.Attempts) != 0 {
		t.Fatalf("filtered history contained old target: %+v, %v", page, readErr)
	}
	if err := reopened.DeleteConnection(first.ID); err != nil {
		t.Fatal(err)
	}
	first.CreatedAt = time.Time{}
	first.Docker.Endpoint = stale.Docker.Endpoint
	if err := reopened.SaveConnection(first); err != nil {
		t.Fatal(err)
	}
	entry, target, readErr = reopened.GetScheduledUpdateAttempt(id)
	if readErr != nil || entry.ConnectionCurrent || target.ID != "" {
		t.Fatalf("recreated connection resolved to old history: %+v, %q, %v", entry, target.ID, readErr)
	}
}

func TestScheduledUpdateHistoryTriggers(t *testing.T) {
	state, connection := newHistoryTestStore(t)
	legacy := `[{"id":"legacy","started_at":"2020-01-01T00:00:00Z","connection_id":"first","container_id":"legacy-container","reference":"example/web:old","outcome":"updated"}]`
	if err := os.WriteFile(filepath.Join(state.Dir(), scheduledUpdateHistoryFile), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	page, err := state.ScheduledUpdateHistory(ScheduledUpdateHistoryQuery{})
	if err != nil || len(page.Attempts) != 1 || page.Attempts[0].Trigger != UpdateTriggerAutomatic {
		t.Fatalf("legacy history: %+v, %v", page, err)
	}
	page, err = state.ScheduledUpdateHistory(ScheduledUpdateHistoryQuery{Trigger: UpdateTriggerAutomatic})
	if err != nil || len(page.Attempts) != 1 || page.Attempts[0].ID != "legacy" {
		t.Fatalf("legacy history filtered by automatic trigger: %+v, %v", page, err)
	}
	if entry, _, getErr := state.GetScheduledUpdateAttempt("legacy"); getErr != nil || entry.Trigger != UpdateTriggerAutomatic {
		t.Fatalf("legacy attempt: %+v, %v", entry, getErr)
	}

	manual := ScheduledUpdateAttempt{
		ContainerID: "manual-container", Trigger: UpdateTriggerManual,
		Reference: "example/web:old", AttemptedReference: "example/web:selected",
	}
	invalid := manual
	invalid.Trigger = "unsupported"
	if id, startErr := state.StartScheduledUpdateAttempt(connection, invalid); startErr == nil || id != "" {
		t.Fatalf("invalid trigger was accepted: %q, %v", id, startErr)
	}
	manualID, err := state.StartScheduledUpdateAttempt(connection, manual)
	if err != nil {
		t.Fatal(err)
	}
	if finishErr := state.FinishScheduledUpdateAttempt(manualID, ScheduledUpdateCompletion{Outcome: ScheduledUpdateUpdated}); finishErr != nil {
		t.Fatal(finishErr)
	}
	automaticID, err := state.StartScheduledUpdateAttempt(connection, ScheduledUpdateAttempt{ContainerID: "automatic-container"})
	if err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(state.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	page, err = reopened.ScheduledUpdateHistory(ScheduledUpdateHistoryQuery{})
	if err != nil || len(page.Attempts) != 3 {
		t.Fatalf("mixed history after reopen: %+v, %v", page, err)
	}
	expectedTriggers := map[string]UpdateTrigger{
		"legacy": UpdateTriggerAutomatic, automaticID: UpdateTriggerAutomatic, manualID: UpdateTriggerManual,
	}
	for _, entry := range page.Attempts {
		if entry.Trigger != expectedTriggers[entry.ID] {
			t.Errorf("attempt %s has trigger %q, want %q", entry.ID, entry.Trigger, expectedTriggers[entry.ID])
		}
	}
	entry, _, err := reopened.GetScheduledUpdateAttempt(manualID)
	if err != nil || entry.Trigger != UpdateTriggerManual || entry.Reference != manual.Reference || entry.AttemptedReference != manual.AttemptedReference {
		t.Fatalf("manual attempt after reopen: %+v, %v", entry, err)
	}
}

func TestScheduledUpdateHistoryConcurrentAttemptsAndFailedFinish(t *testing.T) {
	state, first := newHistoryTestStore(t)
	second := first
	second.ID = "second"
	if err := state.SaveConnection(second); err != nil {
		t.Fatal(err)
	}
	second, _ = state.GetConnection(second.ID)
	ids := make([]string, 12)
	var group sync.WaitGroup
	for i := range ids {
		group.Add(1)
		go func() {
			defer group.Done()
			connection := first
			if i%2 == 1 {
				connection = second
			}
			var err error
			ids[i], err = state.StartScheduledUpdateAttempt(connection, ScheduledUpdateAttempt{ContainerID: strconv.Itoa(i)})
			if err != nil {
				t.Errorf("start %d: %v", i, err)
				return
			}
			if err := state.FinishScheduledUpdateAttempt(ids[i], ScheduledUpdateCompletion{Outcome: ScheduledUpdateRolledBack}); err != nil {
				t.Errorf("finish %d: %v", i, err)
			}
		}()
	}
	group.Wait()

	page, readErr := state.ScheduledUpdateHistory(ScheduledUpdateHistoryQuery{Limit: 5, FailuresOnly: true})
	if readErr != nil || len(page.Attempts) != 5 || page.NextCursor == "" {
		t.Fatalf("first page: %+v, %v", page, readErr)
	}
	// A new attempt between page reads must not duplicate an entry or move the cursor.
	id, startErr := state.StartScheduledUpdateAttempt(first, ScheduledUpdateAttempt{ContainerID: "retry"})
	if startErr != nil {
		t.Fatal(startErr)
	}
	history := filepath.Join(state.Dir(), scheduledUpdateHistoryFile)
	backup := history + ".backup"
	if err := os.Rename(history, backup); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(history, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := state.FinishScheduledUpdateAttempt(id, ScheduledUpdateCompletion{Outcome: ScheduledUpdateFailed}); err == nil {
		t.Fatal("failed write reported completion")
	}
	if entry, _, err := state.GetScheduledUpdateAttempt(id); err != nil || entry.Outcome != ScheduledUpdateRunning {
		t.Fatalf("failed write altered persisted state: %+v, %v", entry, err)
	}
	if err := os.Remove(history); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(backup, history); err != nil {
		t.Fatal(err)
	}
	if _, err := state.StartScheduledUpdateAttempt(first, ScheduledUpdateAttempt{ContainerID: "retry"}); err != nil {
		t.Fatalf("retry could not recover completion: %v", err)
	}
	if entry, _, err := state.GetScheduledUpdateAttempt(id); err != nil || entry.Outcome != ScheduledUpdateFailed {
		t.Fatalf("retry did not durably recover completion: %+v, %v", entry, err)
	}

	seen := make(map[string]bool)
	for {
		for _, attempt := range page.Attempts {
			if seen[attempt.ID] || attempt.ID == id {
				t.Fatalf("pagination returned duplicate or newer attempt %s", attempt.ID)
			}
			seen[attempt.ID] = true
		}
		if page.NextCursor == "" {
			break
		}
		page, readErr = state.ScheduledUpdateHistory(ScheduledUpdateHistoryQuery{Limit: 5, FailuresOnly: true, Cursor: page.NextCursor})
		if readErr != nil {
			t.Fatal(readErr)
		}
	}
	for _, id := range ids {
		if !seen[id] {
			t.Fatalf("concurrent attempt %s absent across pages", id)
		}
	}
}

func TestScheduledUpdateHistoryBoundKeepsOutstandingAttempts(t *testing.T) {
	state, first := newHistoryTestStore(t)
	start := time.Now().UTC().Add(-time.Hour)
	state.scheduledUpdates.loaded = true
	for i := range scheduledUpdateHistoryLimit {
		record := scheduledUpdateHistoryRecord{
			ScheduledUpdateAttempt:    ScheduledUpdateAttempt{ID: strconv.Itoa(i), StartedAt: start.Add(time.Duration(i) * time.Second), ContainerID: strconv.Itoa(i)},
			ScheduledUpdateCompletion: ScheduledUpdateCompletion{Outcome: ScheduledUpdateFailed},
		}
		state.scheduledUpdates.records = append(state.scheduledUpdates.records, record)
	}
	state.scheduledUpdates.records[0].Outcome = ScheduledUpdateRunning
	if _, err := state.StartScheduledUpdateAttempt(first, ScheduledUpdateAttempt{ContainerID: "new"}); err != nil {
		t.Fatal(err)
	}
	if got := len(state.scheduledUpdates.records); got != scheduledUpdateHistoryLimit {
		t.Fatalf("journal size: %d", got)
	}
	if got, _, err := state.GetScheduledUpdateAttempt("0"); err != nil || got.Outcome != ScheduledUpdateRunning {
		t.Fatalf("outstanding oldest record removed: %+v, %v", got, err)
	}
	if _, _, err := state.GetScheduledUpdateAttempt("1"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("oldest terminal result kept: %v", err)
	}
}
