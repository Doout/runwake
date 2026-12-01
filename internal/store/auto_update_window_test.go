package store

import (
	"github.com/Doout/runwake/internal/model"
	"testing"
)

func TestWindowAndEnrollmentsPersistTogether(t *testing.T) {
	s, c := newHistoryTestStore(t)
	w := &model.AutoUpdateWindow{Start: "23:00", End: "02:00", Timezone: "UTC"}
	if err := s.SetAutoUpdateWindow(c, w); err != nil {
		t.Fatal(err)
	}
	if _, err := s.AutoUpdateEnrollments(c, func(m map[string]AutoUpdateEnrollment) error {
		m["one"] = AutoUpdateEnrollment{Reference: "nginx:latest"}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(s.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	got, err := reopened.AutoUpdateWindow(c)
	if err != nil || got == nil || *got != *w {
		t.Fatalf("window: %+v, %v", got, err)
	}
	if _, err := reopened.AutoUpdateEnrollments(c, func(m map[string]AutoUpdateEnrollment) error { delete(m, "one"); return nil }); err != nil {
		t.Fatal(err)
	}
	got, err = reopened.AutoUpdateWindow(c)
	if err != nil || got == nil || *got != *w {
		t.Fatalf("enrollment removal lost window: %+v, %v", got, err)
	}
	if err := reopened.SetAutoUpdateWindow(c, nil); err != nil {
		t.Fatal(err)
	}
	got, err = reopened.AutoUpdateWindow(c)
	if err != nil || got != nil {
		t.Fatalf("clear: %+v, %v", got, err)
	}
}
