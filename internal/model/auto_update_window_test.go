package model

import (
	"testing"
	"time"
)

func TestAutoUpdateWindowValidation(t *testing.T) {
	for _, w := range []AutoUpdateWindow{{"1:00", "02:00", "UTC"}, {"24:00", "02:00", "UTC"}, {"01:60", "02:00", "UTC"}, {"01:00", "01:00", "UTC"}, {"01:00", "02:00", "Local"}, {"01:00", "02:00", "Missing/Zone"}} {
		if w.Validate() == nil {
			t.Errorf("accepted invalid window %+v", w)
		}
	}
}

func TestAutoUpdateWindowOccurrence(t *testing.T) {
	tests := []struct {
		w         AutoUpdateWindow
		now, want string
	}{
		{AutoUpdateWindow{"09:00", "10:00", "UTC"}, "2026-01-01T08:59:59Z", ""},
		{AutoUpdateWindow{"09:00", "10:00", "UTC"}, "2026-01-01T09:00:00Z", "2026-01-01"},
		{AutoUpdateWindow{"09:00", "10:00", "UTC"}, "2026-01-01T10:00:00Z", ""},
		{AutoUpdateWindow{"23:00", "02:00", "UTC"}, "2026-01-01T23:00:00Z", "2026-01-01"},
		{AutoUpdateWindow{"23:00", "02:00", "UTC"}, "2026-01-02T01:59:59Z", "2026-01-01"},
		{AutoUpdateWindow{"23:00", "02:00", "UTC"}, "2026-01-02T02:00:00Z", ""},
		{AutoUpdateWindow{"01:00", "02:00", "America/Toronto"}, "2026-11-01T05:30:00Z", "2026-11-01"},
		{AutoUpdateWindow{"01:00", "02:00", "America/Toronto"}, "2026-11-01T06:30:00Z", "2026-11-01"},
	}
	for _, tt := range tests {
		now, err := time.Parse(time.RFC3339, tt.now)
		if err != nil {
			t.Fatal(err)
		}
		if got := tt.w.Occurrence(now); got != tt.want {
			t.Errorf("%+v at %s: got %q, want %q", tt.w, tt.now, got, tt.want)
		}
	}
}
