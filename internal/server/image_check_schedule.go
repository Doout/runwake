package server

import (
	"context"
	"encoding/json"
	"errors"
	"hash/fnv"
	"maps"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

type imageRegistryChecker interface {
	Check(ctx context.Context, connection string, identity imageregistry.Identity) imageregistry.Result
}

type imageCheckScheduler struct {
	mu          sync.Mutex
	connections map[string]*scheduledConnection
}

type scheduledConnection struct {
	state         store.ImageCheckSchedule
	configured    bool
	cancelRun     context.CancelFunc
	windowRetryAt time.Time
	windowLoaded  bool
	window        *model.AutoUpdateWindow
}

type scheduleResponse struct {
	Enabled       bool                            `json:"enabled"`
	Running       bool                            `json:"running"`
	LastCheckedAt *time.Time                      `json:"last_checked_at,omitempty"`
	NextCheckAt   *time.Time                      `json:"next_check_at,omitempty"`
	Error         string                          `json:"error,omitempty"`
	Results       map[string]imageregistry.Result `json:"results"`
}

func directDocker(c model.Connection) bool {
	return c.Kind == model.ConnectionDocker && c.Mode == model.ModeDirect
}

func dockerTargetFingerprint(c model.Connection) string {
	return store.DockerTargetFingerprint(c)
}

func freshSchedule(c model.Connection, enabled bool) store.ImageCheckSchedule {
	data := store.ImageCheckSchedule{
		ConnectionCreatedAt: c.CreatedAt, ConnectionUpdatedAt: c.UpdatedAt, TargetFingerprint: dockerTargetFingerprint(c),
		Enabled: enabled, Results: make(map[string]imageregistry.Result),
	}
	if enabled {
		// Distribute newly enabled connections across the first half minute.
		h := fnv.New32a()
		_, _ = h.Write([]byte(c.ID))
		next := time.Now().UTC().Add(time.Duration(h.Sum32()%26) * time.Second)
		data.NextCheckAt = &next
	}
	return data
}

// scheduleLocked lazily loads persisted results. They are immutable once published.
func (s *Server) scheduleLocked(c model.Connection) (*scheduledConnection, error) {
	current, ok := s.state.GetConnection(c.ID)
	if !ok || !current.UpdatedAt.Equal(c.UpdatedAt) {
		return nil, errors.New("connection changed")
	}
	if s.imageSchedules.connections == nil {
		s.imageSchedules.connections = make(map[string]*scheduledConnection)
	}
	entry := s.imageSchedules.connections[c.ID]
	loaded := entry == nil
	if loaded {
		data, exists, err := s.state.ReadImageCheckSchedule(c.ID)
		if err != nil {
			return nil, err
		}
		if !exists {
			data = freshSchedule(c, false)
		}
		entry = &scheduledConnection{state: data, configured: exists}
		s.imageSchedules.connections[c.ID] = entry
	}
	if (loaded && entry.configured) || !entry.state.ConnectionUpdatedAt.Equal(c.UpdatedAt) || !entry.state.ConnectionCreatedAt.Equal(c.CreatedAt) {
		if entry.cancelRun != nil {
			entry.cancelRun()
		}
		entry.windowLoaded = false
		sameConnection := entry.state.ConnectionCreatedAt.Equal(c.CreatedAt)
		if sameConnection && entry.state.TargetFingerprint == dockerTargetFingerprint(c) {
			entry.state.ConnectionUpdatedAt = c.UpdatedAt
		} else {
			reset := freshSchedule(c, false)
			if entry.configured {
				// Persist the reset so repointing the connection back cannot revive a previous opt-in.
				if err := s.state.SaveImageCheckSchedule(c.ID, reset); err != nil {
					delete(s.imageSchedules.connections, c.ID)
					return nil, err
				}
			}
			entry.state = reset
		}
	}

	return entry, nil
}

func (s *Server) invalidateScheduledWindow(id string) {
	s.imageSchedules.mu.Lock()
	defer s.imageSchedules.mu.Unlock()
	if entry := s.imageSchedules.connections[id]; entry != nil {
		entry.windowLoaded = false
		entry.windowRetryAt = time.Time{}
	}
}

// Called under the schedule lock. Window writes invalidate the cached policy.
func (s *Server) scheduledWindowOccurrence(c model.Connection, entry *scheduledConnection, now time.Time) string {
	if !c.CanManageDocker() {
		return ""
	}
	if !entry.windowLoaded {
		window, err := s.state.AutoUpdateWindow(c)
		if err != nil {
			s.logger.Warn("could not read automatic update window", "connection", c.ID, "error", err)
			return ""
		}
		entry.window, entry.windowLoaded = window, true
	}
	if entry.window == nil {
		return ""
	}
	date := entry.window.Occurrence(now)
	if date == "" {
		return ""
	}
	return date + "/" + entry.window.Timezone + "/" + entry.window.Start + "/" + entry.window.End
}

func (s *Server) removeImageCheckSchedule(id string) {
	s.imageSchedules.mu.Lock()
	defer s.imageSchedules.mu.Unlock()
	if entry := s.imageSchedules.connections[id]; entry != nil && entry.cancelRun != nil {
		entry.cancelRun()
	}
	delete(s.imageSchedules.connections, id)
	if err := s.state.RemoveImageCheckSchedule(id); err != nil {
		s.logger.Warn("could not remove hourly image check schedule", "connection", id, "error", err)
	}
}

func (s *Server) configureImageChecks(c model.Connection, enabled, bootstrap bool) (scheduleResponse, error) {
	s.imageSchedules.mu.Lock()
	defer s.imageSchedules.mu.Unlock()
	entry, err := s.scheduleLocked(c)
	if err != nil {
		return scheduleResponse{}, err
	}
	if !entry.configured || (!bootstrap && entry.state.Enabled != enabled) {
		data := freshSchedule(c, enabled)
		if err := s.state.SaveImageCheckSchedule(c.ID, data); err != nil {
			return scheduleResponse{}, err
		}
		if entry.cancelRun != nil {
			entry.cancelRun()
		}
		entry.state, entry.configured = data, true
	}
	return imageScheduleResponse(entry), nil
}

func imageScheduleResponse(entry *scheduledConnection) scheduleResponse {
	data := entry.state
	return scheduleResponse{Enabled: data.Enabled, Running: data.Enabled && entry.cancelRun != nil, LastCheckedAt: data.LastCheckedAt,
		NextCheckAt: data.NextCheckAt, Error: data.Error, Results: data.Results}
}

func (s *Server) handleImageCheckSchedule(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	c, ok := s.state.GetConnection(r.PathValue("id"))
	if !ok || (c.Mode == model.ModeAgent && !s.remoteAgentsEnabled) {
		writeError(w, http.StatusNotFound, "connection not found")
		return
	}
	if !directDocker(c) {
		writeError(w, http.StatusBadRequest, "hourly image checks require a direct Docker connection")
		return
	}
	var response scheduleResponse
	var err error
	if r.Method == http.MethodPut {
		var req struct {
			Enabled *bool `json:"enabled"`
		}
		if !decodeJSON(w, r, 1024, &req) {
			return
		}
		if req.Enabled == nil {
			writeError(w, http.StatusBadRequest, "enabled is required")
			return
		}
		response, err = s.configureImageChecks(c, *req.Enabled, false)
	} else {
		s.imageSchedules.mu.Lock()
		var entry *scheduledConnection
		entry, err = s.scheduleLocked(c)
		if err == nil {
			response = imageScheduleResponse(entry)
		}
		s.imageSchedules.mu.Unlock()
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not access the image check schedule")
		return
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) RunImageCheckSchedules(ctx context.Context, bootstrapID string) {
	if bootstrapID != "" {
		if c, ok := s.state.GetConnection(bootstrapID); ok && directDocker(c) {
			if _, err := s.configureImageChecks(c, true, true); err != nil {
				s.logger.Error("could not initialize hourly image checks", "connection", c.ID, "error", err)
			}
		} else {
			s.logger.Warn("hourly image check bootstrap requires a saved direct Docker connection")
		}
	}
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		s.runImageCheckSchedules(ctx, time.Now())
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Server) runImageCheckSchedules(ctx context.Context, now time.Time) {
	// Two connection workers leave capacity for interactive registry checks.
	jobs := make(chan model.Connection)
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for c := range jobs {
				s.runDueImageChecks(ctx, c, now)
			}
		}()
	}
	for _, c := range s.state.ListConnections() {
		if !directDocker(c) {
			continue
		}
		select {
		case jobs <- c:
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			break
		}
	}
	close(jobs)
	wg.Wait()
}

func (s *Server) runDueImageChecks(ctx context.Context, c model.Connection, now time.Time) {
	s.imageSchedules.mu.Lock()
	entry, err := s.scheduleLocked(c)
	if err != nil {
		s.imageSchedules.mu.Unlock()
		s.logger.Error("could not read hourly image check schedule", "connection", c.ID, "error", err)
		return
	}
	if ctx.Err() != nil || entry.cancelRun != nil || !entry.state.Enabled || entry.state.NextCheckAt == nil {
		s.imageSchedules.mu.Unlock()
		return
	}
	hourly := !entry.state.NextCheckAt.After(now)
	occurrence := s.scheduledWindowOccurrence(c, entry, now)
	opening := occurrence != "" && occurrence != entry.state.LastWindowOccurrence
	if !hourly && (!opening || now.Before(entry.windowRetryAt)) {
		s.imageSchedules.mu.Unlock()
		return
	}
	// A busy endpoint can be retried on the next tick without consuming its window.
	if !hourly {
		release, acquired := s.tryDockerMutation(c, true)
		if !acquired {
			s.imageSchedules.mu.Unlock()
			return
		}
		release()
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	entry.cancelRun = cancel
	s.imageSchedules.mu.Unlock()

	var selected []string
	var checkErr error
	if !hourly {
		var policies map[string]store.AutoUpdateEnrollment
		policies, checkErr = s.autoUpdateEnrollments(c)
		selected = slices.Sorted(maps.Keys(policies))
	}
	var results map[string]imageregistry.Result
	if checkErr == nil && (hourly || len(selected) > 0) {
		results, checkErr = s.scanImageChecks(runCtx, c, selected)
	}
	s.imageSchedules.mu.Lock()

	current, exists := s.state.GetConnection(c.ID)
	if runCtx.Err() != nil || !exists || !current.UpdatedAt.Equal(c.UpdatedAt) {
		entry.cancelRun = nil
		s.imageSchedules.mu.Unlock()
		return
	}
	finished := s.updateNow().UTC()
	data := entry.state
	if hourly {
		occurrence = s.scheduledWindowOccurrence(c, entry, finished)
		opening = occurrence != "" && occurrence != data.LastWindowOccurrence
		next := finished.Add(time.Hour)
		data.LastCheckedAt, data.NextCheckAt = &finished, &next
		if results != nil {
			data.Results = results
		}
		data.Error = ""
		if checkErr != nil {
			data.Error = checkErr.Error()
		}
	} else if len(results) > 0 {
		data.Results = maps.Clone(data.Results)
		if data.Results == nil {
			data.Results = make(map[string]imageregistry.Result)
		}
		maps.Copy(data.Results, results)
	}
	var release func()
	if opening {
		if checkErr != nil && len(results) == 0 {
			entry.windowRetryAt = finished.Add(15 * time.Second)
		} else if unlock, acquired := s.tryDockerMutation(c, true); acquired {
			release = sync.OnceFunc(unlock)
			defer release()
			data.LastWindowOccurrence = occurrence
		}
	}
	saveErr := s.state.SaveImageCheckSchedule(c.ID, data)
	if saveErr != nil {
		s.logger.Error("could not persist hourly image checks", "connection", c.ID, "error", saveErr)
		// Back off in memory even when persistence is temporarily unavailable.
		data.Error = "Could not persist hourly image checks."
	}
	entry.state = data
	s.imageSchedules.mu.Unlock()
	updates := 0
	for _, result := range results {
		if result.Status == "update_available" || result.NewerTag != "" {
			updates++
		}
	}
	s.logger.Info("scheduled image checks completed", "hourly", hourly, "connection", c.ID, "checked", len(results), "updates", updates, "last_checked_at", finished, "next_check_at", data.NextCheckAt, "error", checkErr)
	// Use only findings from this run. Persist observations before acting, and
	// keep the run cancelable until all its enrolled updates have finished.
	if saveErr == nil && c.CanManageDocker() && (!opening || release != nil) {
		s.applyScheduledImageUpdates(runCtx, c, results, release)
	}
	s.imageSchedules.mu.Lock()
	entry.cancelRun = nil
	s.imageSchedules.mu.Unlock()
}

func (s *Server) scanImageChecks(ctx context.Context, c model.Connection, ids []string) (map[string]imageregistry.Result, error) {
	runtime, err := s.factory.ProviderFor(c)
	if err != nil {
		return nil, errors.New("could not open the Docker connection")
	}
	if transport, ok := runtime.(interface{ CloseIdleConnections() }); ok {
		defer transport.CloseIdleConnections()
	}
	inventory, ok := runtime.(provider.DockerRegistryInventory)
	reader, canInspect := runtime.(provider.DockerRegistryImageReader)
	if !ok || !canInspect {
		return nil, errors.New("image checks are unavailable for this connection")
	}
	if ids == nil {
		discovery, cancel := context.WithTimeout(ctx, 30*time.Second)
		ids, err = inventory.RunningDockerContainerIDs(discovery)
		cancel()
		if err != nil {
			return nil, errors.New("could not read the Docker container inventory")
		}
	}
	results := make(map[string]imageregistry.Result, len(ids))
	cache := make(map[string]imageregistry.Result)
	var checkErr error
	// Pace distinct image checks as well as honoring registry Retry-After via Checker.
	pace := time.NewTicker(250 * time.Millisecond)
	defer pace.Stop()
	for _, id := range ids {
		if ctx.Err() != nil {
			return results, ctx.Err()
		}
		if !fullDockerContainerIDPattern.MatchString(id) {
			continue
		}
		inspect, cancel := context.WithTimeout(ctx, 15*time.Second)
		identity, err := reader.RegistryImageIdentity(inspect, id)
		cancel()
		if err != nil {
			checkErr = errors.New("could not verify one or more Docker containers")
			continue
		}
		if !identity.Running || identity.Reference == "" || identity.ObservedID == "" {
			continue
		}
		// Include the exact manifest/config and every platform field. A shared tag
		// alone does not establish that two containers run the same image.
		key, _ := json.Marshal(identity)
		result, exists := cache[string(key)]
		if !exists {
			if len(cache) != 0 {
				select {
				case <-ctx.Done():
					return results, ctx.Err()
				case <-pace.C:
				}
			}
			select {
			case <-ctx.Done():
				return results, ctx.Err()
			case s.registryChecks <- struct{}{}:
			}
			check, cancel := context.WithTimeout(ctx, 15*time.Second)
			result = s.registry.Check(check, c.ID, identity)
			cancel()
			<-s.registryChecks
			cache[string(key)] = result
		}
		results[id] = result
	}
	return results, checkErr
}
