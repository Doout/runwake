package storage

import (
	"errors"
	"strings"
	"time"
)

type Snapshot struct {
	Nodes   []Node   `json:"nodes"`
	Volumes []Volume `json:"volumes"`
	Busy    bool     `json:"busy"`
}

type Node struct {
	ID        string `json:"id"`
	Label     string `json:"label"`
	Available int    `json:"available"`
}

type Volume struct {
	Name     string `json:"name"`
	Node     string `json:"node"`
	Port     int    `json:"port"`
	Profile  string `json:"profile"`
	Schedule string `json:"schedule"`
	State    string `json:"state"`
	Job      *Job   `json:"job,omitempty"`
}

type Job struct {
	Action  string    `json:"action"`
	Status  string    `json:"status"`
	Message string    `json:"message"`
	At      time.Time `json:"at"`
}

type Action struct {
	Action   string `json:"action"`
	Name     string `json:"name"`
	Node     string `json:"node,omitempty"`
	Schedule string `json:"schedule,omitempty"`
}

func validName(name string) bool {
	return namePattern.MatchString(name) && !strings.HasSuffix(name, "-")
}

func validSchedule(schedule string) bool {
	return schedule == "off" || schedule == "hourly" || schedule == "daily"
}

func (a Action) Validate() error {
	if !validName(a.Name) {
		return errors.New("invalid volume name")
	}
	if a.Action != "create" && a.Node != "" {
		return errors.New("node can only be selected at creation")
	}
	switch a.Action {
	case "create":
		if !validName(a.Node) || a.Name == "vaultwarden" || a.Name == "controller" || strings.HasSuffix(a.Name, "-tunnel") {
			return errors.New("invalid node or reserved volume name")
		}
		if a.Schedule == "" {
			return nil
		}
		fallthrough
	case "schedule":
		if !validSchedule(a.Schedule) {
			return errors.New("invalid backup schedule")
		}
	case "backup", "verify", "repair", "check":
		if a.Schedule != "" {
			return errors.New("unexpected backup schedule")
		}
	default:
		return errors.New("invalid storage action")
	}
	return nil
}

type operation struct {
	Action, Name, Target, Profile, Schedule, ID string
	Port, UID                                   int
}
