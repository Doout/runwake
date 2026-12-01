package store

import (
	"testing"

	"github.com/Doout/runwake/internal/model"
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
	if _, editErr := reopened.AutoUpdateEnrollments(c, func(m map[string]AutoUpdateEnrollment) error { delete(m, "one"); return nil }); editErr != nil {
		t.Fatal(editErr)
	}
	got, err = reopened.AutoUpdateWindow(c)
	if err != nil || got == nil || *got != *w {
		t.Fatalf("enrollment removal lost window: %+v, %v", got, err)
	}
	if clearErr := reopened.SetAutoUpdateWindow(c, nil); clearErr != nil {
		t.Fatal(clearErr)
	}
	got, err = reopened.AutoUpdateWindow(c)
	if err != nil || got != nil {
		t.Fatalf("clear: %+v, %v", got, err)
	}
}
