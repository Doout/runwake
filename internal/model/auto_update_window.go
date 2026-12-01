package model

import (
	"errors"
	"fmt"
	"sync"
	"time"
	_ "time/tzdata" // Keep IANA time zones available in minimal deployments.
)

// AutoUpdateWindow restricts automatic replacements to a daily local-time interval.
type AutoUpdateWindow struct {
	Start    string `json:"start"`
	End      string `json:"end"`
	Timezone string `json:"timezone"`
}

func windowMinute(value string) (int, bool) {
	if len(value) != len("15:04") {
		return 0, false
	}
	parsed, err := time.Parse("15:04", value)
	if err != nil {
		return 0, false
	}
	return parsed.Hour()*60 + parsed.Minute(), true
}

// Bound the cache because time zone names can originate in API requests.
var windowLocations = struct {
	sync.Mutex
	items map[string]*time.Location
}{items: make(map[string]*time.Location)}

func windowLocation(name string) (*time.Location, error) {
	windowLocations.Lock()
	defer windowLocations.Unlock()
	if loc := windowLocations.items[name]; loc != nil {
		return loc, nil
	}
	loc, err := time.LoadLocation(name)
	if err == nil && len(windowLocations.items) < 128 {
		windowLocations.items[name] = loc
	}
	return loc, err
}

func (w AutoUpdateWindow) parse() (int, int, *time.Location, error) {
	start, startOK := windowMinute(w.Start)
	end, endOK := windowMinute(w.End)
	if !startOK || !endOK || start == end {
		return 0, 0, nil, errors.New("start and end must be distinct times in HH:MM format")
	}
	if w.Timezone == "" || w.Timezone == "Local" {
		return 0, 0, nil, errors.New("timezone must be an IANA time zone")
	}
	loc, err := windowLocation(w.Timezone)
	if err != nil {
		return 0, 0, nil, fmt.Errorf("invalid timezone: %w", err)
	}
	return start, end, loc, nil
}

func (w AutoUpdateWindow) Validate() error {
	_, _, _, err := w.parse()
	return err
}

// Occurrence returns the local opening date when the interval contains now.
func (w AutoUpdateWindow) Occurrence(now time.Time) string {
	start, end, loc, err := w.parse()
	if err != nil {
		return ""
	}
	local := now.In(loc)
	minute := local.Hour()*60 + local.Minute()
	if start < end {
		if minute < start || minute >= end {
			return ""
		}
	} else {
		if minute >= end && minute < start {
			return ""
		}
		if minute < end {
			// Noon avoids unusual time-zone transitions at midnight.
			local = time.Date(local.Year(), local.Month(), local.Day(), 12, 0, 0, 0, loc).AddDate(0, 0, -1)
		}
	}
	return local.Format("2006-01-02")
}

func (w AutoUpdateWindow) Allows(now time.Time) bool { return w.Occurrence(now) != "" }
