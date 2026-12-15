package storage

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

type controllerConfig struct {
	Nodes       []nodeConfig  `json:"nodes"`
	Vaultwarden *importConfig `json:"vaultwarden,omitempty"`
}

type nodeConfig struct {
	ConnectionID string `json:"connection_id,omitempty"`
	RuntimeID    string `json:"runtime_id,omitempty"`

	ID     string `json:"id"`
	Label  string `json:"label"`
	Target string `json:"target"`
	UID    int    `json:"uid"`
	Ports  []int  `json:"ports"`
}

type importConfig struct {
	Node     string `json:"node"`
	Port     int    `json:"port"`
	Schedule string `json:"schedule"`
}

// Bind allocations to their original SSH target and UID. Reassigning a
// configured node must never silently redirect a repair or backup.
type allocation struct {
	Volume
	ID     string `json:"id"`
	Target string `json:"target"`
	UID    int    `json:"uid"`
}

func (c controllerConfig) node(id string) (nodeConfig, bool) {
	for _, n := range c.Nodes {
		if n.ID == id {
			return n, true
		}
	}
	return nodeConfig{}, false
}

var identityPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$`)

func (c controllerConfig) validate() error {
	if len(c.Nodes) == 0 {
		return errors.New("configure at least one storage node")
	}
	nodes := map[string]bool{}
	connections, runtimes := map[string]bool{}, map[string]bool{}
	ports := map[int]bool{}
	for i, n := range c.Nodes {
		if !validName(n.ID) || nodes[n.ID] || !nodePattern.MatchString(n.Target) || n.UID < 1 || n.UID > 2147483647 || len(n.Label) > 128 || strings.ContainsAny(n.Label, "\r\n") {
			return fmt.Errorf("invalid or duplicate storage node at index %d", i)
		}
		nodes[n.ID] = true
		if n.ConnectionID != "" || n.RuntimeID != "" {
			if !identityPattern.MatchString(n.ConnectionID) || !identityPattern.MatchString(n.RuntimeID) || connections[n.ConnectionID] || runtimes[n.RuntimeID] {
				return fmt.Errorf("invalid or duplicate storage deployment mapping at index %d", i)
			}
			connections[n.ConnectionID], runtimes[n.RuntimeID] = true, true
		}
		if n.Label == "" {
			c.Nodes[i].Label = n.ID
		}
		for _, p := range n.Ports {
			if p < 1024 || p > 65535 || ports[p] {
				return errors.New("invalid or duplicate storage port")
			}
			ports[p] = true
		}
	}
	if v := c.Vaultwarden; v != nil && (!nodes[v.Node] || !validSchedule(v.Schedule) || v.Port < 1024 || v.Port > 65535 || ports[v.Port]) {
		return errors.New("invalid Vaultwarden import or duplicate port")
	}
	return nil
}

func decodeJSON(r io.Reader, dst any) error {
	d := json.NewDecoder(r)
	d.DisallowUnknownFields()
	if err := d.Decode(dst); err != nil {
		return err
	}
	if d.Decode(new(any)) != io.EOF {
		return errors.New("expected a single JSON value")
	}
	return nil
}

func readJSON(path string, dst any) error {
	f, err := os.Open(path) // #nosec G304 -- Paths are supplied by the operator.
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	return decodeJSON(f, dst)
}

func loadAllocations(path string, c controllerConfig) ([]allocation, error) {
	var records []allocation
	if err := readJSON(path, &records); errors.Is(err, os.ErrNotExist) {
		records = []allocation{}
	} else if err != nil {
		return nil, err
	}
	if records == nil {
		return nil, errors.New("invalid storage state")
	}
	names := map[string]bool{}
	ports := map[int]bool{}
	for i := range records {
		a := &records[i]
		n, ok := c.node(a.Node)
		if !ok || a.Target != n.Target || a.UID != n.UID || !validSchedule(a.Schedule) || names[a.Name] || ports[a.Port] {
			return nil, errors.New("storage allocation conflicts with configuration")
		}
		if a.Name == "vaultwarden" {
			v := c.Vaultwarden
			if v == nil || a.Profile != "vaultwarden" || a.ID != "" || a.Port != v.Port || a.Node != v.Node {
				return nil, errors.New("configured Vaultwarden import changed")
			}
		} else {
			create := Action{Action: "create", Name: a.Name, Node: a.Node}
			if !registrationPattern.MatchString(a.ID) || create.Validate() != nil || a.Profile != "nfs" || !slices.Contains(n.Ports, a.Port) {
				return nil, errors.New("invalid storage allocation or removed port")
			}
		}
		names[a.Name], ports[a.Port] = true, true
		if job := a.Job; job != nil && job.Status == "running" {
			a.Job = &Job{ID: job.ID, Action: job.Action, Status: "interrupted", Message: "Controller restarted. Check the volume before retrying.", At: time.Now().UTC()}
			if a.State == "pending" {
				a.State = "failed"
			}
		}
	}
	if v := c.Vaultwarden; v != nil && !names["vaultwarden"] {
		n, _ := c.node(v.Node)
		records = append(records, allocation{Target: n.Target, UID: n.UID, Volume: Volume{Name: "vaultwarden", Node: n.ID, Profile: "vaultwarden", Port: v.Port, Schedule: v.Schedule, State: "ready"}})
	}
	return records, nil
}

func saveAllocations(path string, records []allocation) error {
	dir := filepath.Dir(path)
	f, err := os.CreateTemp(dir, ".storage-*")
	if err != nil {
		return err
	}
	defer func() { _ = os.Remove(f.Name()) }()
	err = json.NewEncoder(f).Encode(records)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(f.Name(), path); err != nil {
		return err
	}
	parent, err := os.Open(dir) // #nosec G304 -- Operator-provided directory.
	if err != nil {
		return err
	}
	defer func() { _ = parent.Close() }()
	return parent.Sync()
}
