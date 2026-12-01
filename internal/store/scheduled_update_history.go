package store

import (
	"cmp"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Doout/runwake/internal/model"
)

const (
	scheduledUpdateHistoryFile            = "scheduled-update-history.json"
	scheduledUpdateHistoryLimit           = 1000
	ScheduledUpdateHistoryDefaultPageSize = 50
	ScheduledUpdateHistoryMaxPageSize     = 100
)

type ScheduledUpdateOutcome string

const (
	ScheduledUpdateRunning     ScheduledUpdateOutcome = "running"
	ScheduledUpdateUpdated     ScheduledUpdateOutcome = "updated"
	ScheduledUpdateDeferred    ScheduledUpdateOutcome = "deferred"
	ScheduledUpdateFailed      ScheduledUpdateOutcome = "failed"
	ScheduledUpdateRolledBack  ScheduledUpdateOutcome = "rolled_back"
	ScheduledUpdateIncomplete  ScheduledUpdateOutcome = "incomplete"
	ScheduledUpdateInterrupted ScheduledUpdateOutcome = "interrupted"
)

type UpdateTrigger string

const (
	UpdateTriggerAutomatic UpdateTrigger = "automatic"
	UpdateTriggerManual    UpdateTrigger = "manual"
)

var (
	ErrScheduledUpdatePending        = errors.New("a scheduled update attempt is already outstanding for this container")
	ErrScheduledUpdateHistoryQuery   = errors.New("invalid scheduled update history query")
	ErrScheduledUpdateHistoryTrigger = errors.New("invalid scheduled update history trigger")
)

// ScheduledUpdateAttempt holds the target and image identities captured before
// replacement. The store assigns the attempt ID, timestamp and connection.
type ScheduledUpdateAttempt struct {
	ID                  string        `json:"id"`
	StartedAt           time.Time     `json:"started_at"`
	ConnectionID        string        `json:"connection_id"`
	ConnectionName      string        `json:"connection_name"`
	WorkloadName        string        `json:"workload_name,omitempty"`
	ContainerID         string        `json:"container_id"`
	ComposeProject      string        `json:"compose_project,omitempty"`
	Trigger             UpdateTrigger `json:"trigger"`
	Reference           string        `json:"reference"`
	AttemptedReference  string        `json:"attempted_reference,omitempty"`
	PreviousDigest      string        `json:"previous_digest"`
	PreviousDigestType  string        `json:"previous_digest_type"`
	AttemptedDigest     string        `json:"attempted_digest"`
	AttemptedDigestType string        `json:"attempted_digest_type"`
}

type ScheduledUpdateCompletion struct {
	Outcome                ScheduledUpdateOutcome `json:"outcome"`
	FinishedAt             *time.Time             `json:"finished_at,omitempty"`
	ReplacementContainerID string                 `json:"replacement_container_id,omitempty"`
	Detail                 string                 `json:"detail,omitempty"`
}

type ScheduledUpdateHistoryEntry struct {
	ScheduledUpdateAttempt
	ScheduledUpdateCompletion
	ConnectionCurrent bool `json:"connection_current"`
}

type ScheduledUpdateHistoryQuery struct {
	ConnectionID string
	FailuresOnly bool
	Trigger      UpdateTrigger
	Limit        int
	Cursor       string
}

type ScheduledUpdateHistoryPage struct {
	Attempts   []ScheduledUpdateHistoryEntry `json:"attempts"`
	NextCursor string                        `json:"next_cursor,omitempty"`
}

type scheduledUpdateHistoryRecord struct {
	ScheduledUpdateAttempt
	ScheduledUpdateCompletion
	ConnectionCreatedAt time.Time `json:"connection_created_at"`
	TargetFingerprint   string    `json:"target_fingerprint"`
}

type scheduledUpdateJournal struct {
	mu                 sync.Mutex
	loaded             bool
	records            []scheduledUpdateHistoryRecord
	pendingCompletions map[string]ScheduledUpdateCompletion
}

type scheduledUpdateHistoryCursor struct {
	StartedAt    time.Time     `json:"at"`
	ID           string        `json:"id"`
	ConnectionID string        `json:"connection_id,omitempty"`
	FailuresOnly bool          `json:"failures_only,omitempty"`
	Trigger      UpdateTrigger `json:"trigger,omitempty"`
}

func historyTarget(c model.Connection) bool {
	return c.Kind == model.ConnectionDocker && c.Mode == model.ModeDirect
}

func (record scheduledUpdateHistoryRecord) matches(c model.Connection) bool {
	return historyTarget(c) && record.ConnectionID == c.ID &&
		record.ConnectionCreatedAt.Equal(c.CreatedAt) && record.TargetFingerprint == DockerTargetFingerprint(c)
}

func (record scheduledUpdateHistoryRecord) view(current bool) ScheduledUpdateHistoryEntry {
	entry := ScheduledUpdateHistoryEntry{record.ScheduledUpdateAttempt, record.ScheduledUpdateCompletion, current}
	if entry.FinishedAt != nil {
		finishedAt := *entry.FinishedAt
		entry.FinishedAt = &finishedAt
	}
	return entry
}

// StartScheduledUpdateAttempt journals the attempt before any replacement can run.
func (s *Store) StartScheduledUpdateAttempt(c model.Connection, attempt ScheduledUpdateAttempt) (string, error) {
	switch attempt.Trigger {
	case "":
		attempt.Trigger = UpdateTriggerAutomatic
	case UpdateTriggerAutomatic, UpdateTriggerManual:
	default:
		return "", fmt.Errorf("invalid update trigger %q", attempt.Trigger)
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	current, ok := s.connections[c.ID]
	if !ok || !current.CanManageDocker() || !current.CreatedAt.Equal(c.CreatedAt) ||
		!current.UpdatedAt.Equal(c.UpdatedAt) || DockerTargetFingerprint(current) != DockerTargetFingerprint(c) {
		return "", ErrAutoUpdateConnectionChanged
	}

	journal := &s.scheduledUpdates
	journal.mu.Lock()
	defer journal.mu.Unlock()
	if err := journal.load(s.dir); err != nil {
		return "", err
	}
	if err := journal.flushCompletions(s.dir); err != nil {
		return "", err
	}
	for _, record := range journal.records {
		if record.Outcome == ScheduledUpdateRunning && record.ContainerID == attempt.ContainerID && record.matches(current) {
			return "", ErrScheduledUpdatePending
		}
	}

	attempt.ID = NewID("update")
	attempt.StartedAt = time.Now().UTC()
	attempt.ConnectionID = current.ID
	attempt.ConnectionName = current.Name
	record := scheduledUpdateHistoryRecord{
		ScheduledUpdateAttempt: attempt, ScheduledUpdateCompletion: ScheduledUpdateCompletion{Outcome: ScheduledUpdateRunning},
		ConnectionCreatedAt: current.CreatedAt, TargetFingerprint: DockerTargetFingerprint(current),
	}
	records := append(slices.Clone(journal.records), record)
	sortScheduledUpdateHistory(records)
	for len(records) > scheduledUpdateHistoryLimit {
		index := len(records) - 1
		for index >= 0 && records[index].Outcome == ScheduledUpdateRunning {
			index--
		}
		if index < 0 {
			return "", errors.New("scheduled update history is full of outstanding attempts")
		}
		records = slices.Delete(records, index, index+1)
	}
	if err := journal.persist(s.dir, records); err != nil {
		return "", err
	}
	return attempt.ID, nil
}

func (s *Store) FinishScheduledUpdateAttempt(id string, completion ScheduledUpdateCompletion) error {
	switch completion.Outcome {
	case ScheduledUpdateUpdated, ScheduledUpdateDeferred, ScheduledUpdateFailed, ScheduledUpdateRolledBack, ScheduledUpdateIncomplete, ScheduledUpdateInterrupted:
	case ScheduledUpdateRunning:
		fallthrough
	default:
		return errors.New("scheduled update completion requires a terminal outcome")
	}
	journal := &s.scheduledUpdates
	journal.mu.Lock()
	defer journal.mu.Unlock()
	if err := journal.load(s.dir); err != nil {
		return err
	}

	index := slices.IndexFunc(journal.records, func(record scheduledUpdateHistoryRecord) bool { return record.ID == id })
	if index < 0 {
		return os.ErrNotExist
	}
	const maxDetailBytes = 2048
	if len(completion.Detail) > maxDetailBytes {
		completion.Detail = strings.ToValidUTF8(completion.Detail[:maxDetailBytes-3], "") + "…"
	}
	current := journal.records[index]
	previous := current.ScheduledUpdateCompletion
	if pending, exists := journal.pendingCompletions[id]; exists {
		previous = pending
	}
	if previous.Outcome != ScheduledUpdateRunning {
		if previous.Outcome != completion.Outcome || previous.ReplacementContainerID != completion.ReplacementContainerID || previous.Detail != completion.Detail {
			return errors.New("scheduled update attempt already has a different outcome")
		}
		return journal.flushCompletions(s.dir)
	}

	finishedAt := time.Now().UTC()
	if finishedAt.Before(current.StartedAt) {
		finishedAt = current.StartedAt
	}
	completion.FinishedAt = &finishedAt
	if journal.pendingCompletions == nil {
		journal.pendingCompletions = make(map[string]ScheduledUpdateCompletion)
	}
	journal.pendingCompletions[id] = completion
	return journal.flushCompletions(s.dir)
}

// GetScheduledUpdateAttempt returns the current connection snapshot only when
// it still refers to the recorded target.
func (s *Store) GetScheduledUpdateAttempt(id string) (ScheduledUpdateHistoryEntry, model.Connection, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	journal := &s.scheduledUpdates
	journal.mu.Lock()
	defer journal.mu.Unlock()
	if err := journal.load(s.dir); err != nil {
		return ScheduledUpdateHistoryEntry{}, model.Connection{}, err
	}
	for _, record := range journal.records {
		if record.ID == id {
			if c := s.connections[record.ConnectionID]; record.matches(c) {
				return record.view(true), cloneConnection(c), nil
			}
			return record.view(false), model.Connection{}, nil
		}
	}
	return ScheduledUpdateHistoryEntry{}, model.Connection{}, os.ErrNotExist
}

func (s *Store) ScheduledUpdateHistory(query ScheduledUpdateHistoryQuery) (ScheduledUpdateHistoryPage, error) {
	limit := query.Limit
	if limit == 0 {
		limit = ScheduledUpdateHistoryDefaultPageSize
	}
	if limit < 1 || limit > ScheduledUpdateHistoryMaxPageSize {
		return ScheduledUpdateHistoryPage{}, ErrScheduledUpdateHistoryQuery
	}
	switch query.Trigger {
	case "", UpdateTriggerAutomatic, UpdateTriggerManual:
	default:
		return ScheduledUpdateHistoryPage{}, ErrScheduledUpdateHistoryTrigger
	}
	var cursor scheduledUpdateHistoryCursor
	if query.Cursor != "" {
		if len(query.Cursor) > 1024 {
			return ScheduledUpdateHistoryPage{}, ErrScheduledUpdateHistoryQuery
		}
		data, err := base64.RawURLEncoding.DecodeString(query.Cursor)
		if err != nil || json.Unmarshal(data, &cursor) != nil || cursor.StartedAt.IsZero() || cursor.ID == "" ||
			cursor.ConnectionID != query.ConnectionID || cursor.FailuresOnly != query.FailuresOnly || cursor.Trigger != query.Trigger {
			return ScheduledUpdateHistoryPage{}, ErrScheduledUpdateHistoryQuery
		}
	}

	s.mu.RLock()
	defer s.mu.RUnlock()
	if query.ConnectionID != "" && !historyTarget(s.connections[query.ConnectionID]) {
		return ScheduledUpdateHistoryPage{}, os.ErrNotExist
	}

	journal := &s.scheduledUpdates
	journal.mu.Lock()
	defer journal.mu.Unlock()
	if err := journal.load(s.dir); err != nil {
		return ScheduledUpdateHistoryPage{}, err
	}

	page := ScheduledUpdateHistoryPage{Attempts: make([]ScheduledUpdateHistoryEntry, 0, limit)}
	for _, record := range journal.records {
		if query.ConnectionID != "" && record.ConnectionID != query.ConnectionID ||
			query.Trigger != "" && record.Trigger != query.Trigger ||
			query.FailuresOnly && (record.Outcome == ScheduledUpdateUpdated || record.Outcome == ScheduledUpdateDeferred || record.Outcome == ScheduledUpdateRunning) {
			continue
		}
		if query.Cursor != "" && compareScheduledUpdateOrder(record.StartedAt, record.ID, cursor.StartedAt, cursor.ID) >= 0 {
			continue
		}
		current := record.matches(s.connections[record.ConnectionID])
		if query.ConnectionID != "" && !current {
			continue
		}
		if len(page.Attempts) == limit {
			last := page.Attempts[len(page.Attempts)-1]
			next := scheduledUpdateHistoryCursor{
				StartedAt: last.StartedAt, ID: last.ID, ConnectionID: query.ConnectionID,
				FailuresOnly: query.FailuresOnly, Trigger: query.Trigger,
			}
			data, err := json.Marshal(next)
			if err != nil {
				return ScheduledUpdateHistoryPage{}, err
			}
			page.NextCursor = base64.RawURLEncoding.EncodeToString(data)
			break
		}
		page.Attempts = append(page.Attempts, record.view(current))
	}
	return page, nil
}

func sortScheduledUpdateHistory(records []scheduledUpdateHistoryRecord) {
	slices.SortFunc(records, func(a, b scheduledUpdateHistoryRecord) int {
		return compareScheduledUpdateOrder(b.StartedAt, b.ID, a.StartedAt, a.ID)
	})
}

func compareScheduledUpdateOrder(a time.Time, aID string, b time.Time, bID string) int {
	if order := a.Compare(b); order != 0 {
		return order
	}
	return cmp.Compare(aID, bID)
}

func (journal *scheduledUpdateJournal) load(dir string) error {
	if journal.loaded {
		return nil
	}
	// #nosec G304 -- dir is the server's configured data directory, and the filename is fixed.
	data, err := os.ReadFile(filepath.Join(dir, scheduledUpdateHistoryFile))
	if errors.Is(err, os.ErrNotExist) {
		journal.loaded = true
		return nil
	}
	if err != nil {
		return fmt.Errorf("read scheduled update history: %w", err)
	}
	var records []scheduledUpdateHistoryRecord
	if err := json.Unmarshal(data, &records); err != nil {
		return fmt.Errorf("decode scheduled update history: %w", err)
	}
	for i := range records {
		if records[i].Trigger == "" {
			records[i].Trigger = UpdateTriggerAutomatic
		}
		if records[i].Outcome == ScheduledUpdateRunning {
			records[i].Outcome = ScheduledUpdateInterrupted
			records[i].Detail = "Runwake restarted before the outcome was recorded."
		}
	}
	sortScheduledUpdateHistory(records)
	journal.records, journal.loaded = records, true
	return nil
}

func (journal *scheduledUpdateJournal) flushCompletions(dir string) error {
	if len(journal.pendingCompletions) == 0 {
		return nil
	}
	records := slices.Clone(journal.records)
	for i := range records {
		if completion, exists := journal.pendingCompletions[records[i].ID]; exists {
			records[i].ScheduledUpdateCompletion = completion
		}
	}
	if err := journal.persist(dir, records); err != nil {
		return err
	}
	clear(journal.pendingCompletions)
	return nil
}

func (journal *scheduledUpdateJournal) persist(dir string, records []scheduledUpdateHistoryRecord) error {
	tmp, err := os.CreateTemp(dir, ".scheduled-update-history-*.tmp")
	if err != nil {
		return err
	}
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
	}()
	if err := json.NewEncoder(tmp).Encode(records); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), filepath.Join(dir, scheduledUpdateHistoryFile)); err != nil {
		return err
	}
	journal.records = records
	return nil
}
