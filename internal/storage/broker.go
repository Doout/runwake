package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"sync"
	"time"
)

type broker struct {
	ctx    context.Context
	config controllerConfig
	path   string
	run    func(context.Context, operation) error

	mu          sync.Mutex
	workers     sync.WaitGroup
	records     []allocation
	busy        bool
	writeFailed bool
}

func (b *broker) snapshot() Snapshot {
	s := Snapshot{Busy: b.busy, Volumes: make([]Volume, 0, len(b.records))}
	used := map[int]bool{}
	for _, a := range b.records {
		used[a.Port] = true
		s.Volumes = append(s.Volumes, a.Volume)
	}
	for _, n := range b.config.Nodes {
		node := Node{ID: n.ID, Label: n.Label, ConnectionID: n.ConnectionID, RuntimeID: n.RuntimeID}
		for _, p := range n.Ports {
			if !used[p] {
				node.Available++
			}
		}
		s.Nodes = append(s.Nodes, node)
	}
	return s
}

func randomID() (string, error) {
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return "", errors.New("could not generate storage ID")
	}
	return hex.EncodeToString(id[:]), nil
}

func (b *broker) allocate(a Action) (allocation, error) {
	n, ok := b.config.node(a.Node)
	if !ok {
		return allocation{}, errors.New("unknown storage node")
	}
	for _, port := range n.Ports {
		if slices.ContainsFunc(b.records, func(r allocation) bool { return r.Port == port }) {
			continue
		}
		id, err := randomID()
		if err != nil {
			return allocation{}, err
		}
		schedule := a.Schedule
		if schedule == "" {
			schedule = "off"
		}
		return allocation{ID: id, Target: n.Target, UID: n.UID, Volume: Volume{Name: a.Name, Node: n.ID, Port: port, Profile: "nfs", Schedule: schedule}}, nil
	}
	return allocation{}, errors.New("no free storage ports on this node")
}

// start reserves the slot durably before the first side effect. Jobs belong to
// the controller lifetime, so closing a browser cannot cancel provisioning.
func (b *broker) start(a Action) (int, error) {
	if b.busy {
		return 409, errors.New("another storage operation is running")
	}
	next := slices.Clone(b.records)
	i := slices.IndexFunc(next, func(r allocation) bool { return r.Name == a.Name })
	if a.Action == "create" {
		if i >= 0 {
			return 409, errors.New("volume name already reserved")
		}
		r, err := b.allocate(a)
		if err != nil {
			return 409, err
		}
		i = len(next)
		next = append(next, r)
	} else if i < 0 {
		return 400, errors.New("unknown volume")
	}
	r := &next[i]
	switch a.Action {
	case "create", "repair":
		r.State = "pending"
	case "check", "verify":
	default:
		if r.State != "ready" {
			return 409, errors.New("repair the volume first")
		}
	}
	op := operation{Action: a.Action, Name: r.Name, Target: r.Target, Profile: r.Profile, Schedule: r.Schedule, ID: r.ID, Port: r.Port, UID: r.UID}
	if a.Action == "schedule" {
		op.Schedule = a.Schedule
	}
	jobID, err := randomID()
	if err != nil {
		return 503, err
	}
	r.Job = &Job{ID: jobID, Action: a.Action, Status: "running", Message: "Operation in progress.", At: time.Now().UTC()}
	if err := saveAllocations(b.path, next); err != nil {
		b.writeFailed = true
		return 503, errors.New("could not persist storage state")
	}
	b.records = next
	b.busy = true
	b.workers.Add(1)
	go b.execute(i, op)
	return 202, nil
}

func (b *broker) execute(i int, op operation) {
	defer b.workers.Done()
	timeout := 45 * time.Minute
	if op.Action == "check" || op.Action == "check-mount" {
		timeout = 2 * time.Minute
	}
	ctx, cancel := context.WithTimeout(b.ctx, timeout)
	defer cancel()
	err := b.run(ctx, op)
	b.mu.Lock()
	defer b.mu.Unlock()
	r := &b.records[i]
	job := &Job{ID: r.Job.ID, Action: op.Action, Status: "succeeded", Message: "Operation completed.", At: time.Now().UTC()}
	if err != nil {
		job.Status, job.Message = "failed", "Storage operation failed."
		switch {
		case errors.Is(err, errExport):
			job.Message = "Storage export or SSH tunnel failed. Check the storage server."
		case errors.Is(err, errMount):
			job.Message = "Mount or volume verification failed. Check the node."
		case errors.Is(err, errBackup):
			job.Message = "Backup operation failed. Check the backup service."
			if op.Action == "verify" {
				job.Message = "Snapshot verification failed. Check the backup repository."
			}
		}
		if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			job.Status, job.Message = "interrupted", "Operation interrupted. Check the volume before retrying."
		}
	} else if op.Action == "schedule" {
		r.Schedule = op.Schedule
	}
	if r.State == "pending" || op.Action == "check" {
		r.State = "ready"
		if err != nil {
			r.State = "failed"
		}
	}
	slog.Info("Storage operation finished", "name", op.Name, "action", op.Action, "status", job.Status, "message", job.Message)
	r.Job = job
	b.busy = false
	b.writeFailed = saveAllocations(b.path, b.records) != nil
}

func (b *broker) process(a *Action) (int, any) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.writeFailed || b.ctx.Err() != nil {
		return 503, map[string]string{"error": "storage controller unavailable"}
	}
	status := 200
	if a != nil {
		code, err := b.start(*a)
		if err != nil {
			return code, map[string]string{"error": err.Error()}
		}
		status = code
	}
	return status, b.snapshot()
}

func (b *broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	var action *Action
	switch {
	case r.URL.Path != "/v1/storage" || r.URL.RawQuery != "":
		w.WriteHeader(http.StatusNotFound)
		return
	case r.Method == http.MethodPost:
		action = &Action{}
		if decodeJSON(http.MaxBytesReader(w, r.Body, 4096), action) != nil || action.Validate() != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "invalid storage request"})
			return
		}
	case r.Method != http.MethodGet:
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	status, response := b.process(action) //nolint:contextcheck // Jobs intentionally outlive HTTP requests.
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(response)
}
