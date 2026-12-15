package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	maxBackupStatusEntries = 128
	maxBackupStatusBytes   = 4096
	backupOverdueAfter     = 2 * time.Hour
)

var (
	backupNodeName = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$`)
	backupTimeUTC  = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?(Z|\+00:00)$`)
)

type backupStatus struct {
	Name         string     `json:"name,omitempty"`
	Node         string     `json:"node,omitempty"`
	LastBackup   *time.Time `json:"last_backup,omitempty"`
	LastVerified *time.Time `json:"last_verified,omitempty"`
	LastAttempt  *time.Time `json:"last_attempt,omitempty"`
	Status       string     `json:"status"`
	Overdue      bool       `json:"overdue"`
}

func listBackupStatus(dir string, now time.Time) []backupStatus {
	dir = filepath.Clean(dir)
	unavailable := []backupStatus{{Status: "unavailable"}}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return unavailable
	}
	f, err := os.Open(dir)
	if err != nil {
		return unavailable
	}
	defer func() { _ = f.Close() }()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return unavailable
	}
	entries, err := f.ReadDir(maxBackupStatusEntries + 1)
	if (err != nil && !errors.Is(err, io.EOF)) || len(entries) > maxBackupStatusEntries {
		return unavailable
	}

	items := make([]backupStatus, 0, len(entries))
	for _, entry := range entries {
		name, ok := strings.CutSuffix(entry.Name(), ".json")
		if ok && deploymentName.MatchString(name) {
			items = append(items, readBackupStatus(filepath.Join(dir, entry.Name()), name, now))
		}
	}
	if current, err := os.Lstat(dir); err != nil || !os.SameFile(info, current) {
		return unavailable
	}
	sort.Slice(items, func(i, j int) bool { return items[i].Name < items[j].Name })
	return items
}

func readBackupStatus(filename, name string, now time.Time) backupStatus {
	unavailable := backupStatus{Name: name, Status: "unavailable"}
	info, err := os.Lstat(filename)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxBackupStatusBytes {
		return unavailable
	}
	f, err := os.Open(filename) //nolint:gosec // The operator supplies the directory and the record name was validated.
	if err != nil {
		return unavailable
	}
	defer func() { _ = f.Close() }()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return unavailable
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBackupStatusBytes+1))
	if err != nil || len(data) > maxBackupStatusBytes {
		return unavailable
	}
	item, ok := parseBackupStatus(data, name, now)
	if !ok {
		return unavailable
	}
	return item
}

func parseBackupStatus(data []byte, name string, now time.Time) (backupStatus, bool) {
	item := backupStatus{}
	dates := map[string]**time.Time{
		"last_backup": &item.LastBackup, "last_verified": &item.LastVerified, "last_attempt": &item.LastAttempt,
	}
	seen := make(map[string]bool, 6)
	dec := json.NewDecoder(bytes.NewReader(data))
	if token, err := dec.Token(); err != nil || token != json.Delim('{') {
		return item, false
	}
	for dec.More() {
		token, err := dec.Token()
		key, ok := token.(string)
		if err != nil || !ok || seen[key] {
			return item, false
		}
		seen[key] = true
		token, err = dec.Token()
		value, ok := token.(string)
		if err != nil || !ok {
			return item, false
		}
		switch key {
		case "name":
			item.Name = value
		case "node":
			item.Node = value
		case "status":
			item.Status = value
		default:
			field, ok := dates[key]
			if !ok || !backupTimeUTC.MatchString(value) {
				return item, false
			}
			ts, err := time.Parse(time.RFC3339Nano, value)
			if err != nil || ts.IsZero() || ts.After(now) {
				return item, false
			}
			utc := ts.UTC()
			*field = &utc
		}
	}
	if token, err := dec.Token(); err != nil || token != json.Delim('}') {
		return item, false
	}
	if _, err := dec.Token(); err != io.EOF {
		return item, false
	}
	if item.Name != name || !backupNodeName.MatchString(item.Node) || (item.Status != "ok" && item.Status != "failed") {
		return item, false
	}
	item.Overdue = item.LastBackup == nil || now.Sub(*item.LastBackup) >= backupOverdueAfter
	return item, true
}
