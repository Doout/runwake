package store

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestAdministratorPersistence(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte("unrelated"), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := OpenAdminStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if configured, configErr := s.Configured(); configured || configErr != nil {
		t.Fatalf("empty store: configured=%v err=%v", configured, configErr)
	}
	password := strings.Repeat("ñ", 36)
	if err = s.Create("Test.Admin_1", password); err != nil {
		t.Fatal(err)
	}
	reopened, err := OpenAdminStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err = reopened.Create("other", "replacing password"); !errors.Is(err, ErrAdminExists) {
		t.Fatalf("reinitialize: %v", err)
	}
	for _, tc := range []struct {
		username, password string
		want               bool
	}{
		{"Test.Admin_1", password, true},
		{"test.admin_1", password, false},
		{"Test.Admin_1", "wrong password", false},
		{"Test.Admin_1", password + "x", false},
	} {
		ok, authErr := reopened.Authenticate(tc.username, tc.password)
		if ok != tc.want || authErr != nil {
			t.Fatalf("authenticate: got %v, %v, want %v", ok, authErr, tc.want)
		}
	}
	body, err := os.ReadFile(s.path)
	if err != nil || bytes.Contains(body, []byte(password)) {
		t.Fatal("stored credential is unreadable or contains plaintext")
	}
	info, err := os.Stat(s.path)
	if err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
		t.Fatal("unexpected credential file permissions")
	}
}

func TestAdministratorValidation(t *testing.T) {
	s, err := OpenAdminStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range [][2]string{
		{"", "test password"}, {"bad/user", "test password"}, {" alice", "test password"},
		{strings.Repeat("A", 65), "test password"}, {"admin", "12345678901"},
		{"admin", strings.Repeat("ñ", 11)}, {"admin", strings.Repeat("😀", 19)},
		{"admin", strings.Repeat("X", 11) + "\xff"},
		{"admin", strings.Repeat("\u00a0", 12)},
	} {
		if err := s.Create(tc[0], tc[1]); !errors.Is(err, ErrInvalidAdminCredentials) {
			t.Fatalf("expected credential validation error, got %v", err)
		}
	}
	if configured, err := s.Configured(); configured || err != nil {
		t.Fatal("invalid creation changed the store")
	}
}

func TestAdministratorCorruptionFailsClosed(t *testing.T) {
	s, err := OpenAdminStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, payload := range []string{
		"", "null", `{"username":"admin","passwordHash":"bogus"}`,
		`{"username":"admin","passwordHash":"$2a$99$` + strings.Repeat(".", 53) + `"}`,
		strings.Repeat(" ", 1025),
	} {
		if err := os.WriteFile(s.path, []byte(payload), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := OpenAdminStore(filepath.Dir(s.path)); err == nil {
			t.Fatal("opened corrupt credential store")
		}
		if ok, err := s.Authenticate("admin", "long password"); err == nil || ok {
			t.Fatal("accepted corrupt credentials")
		}
		if err := s.Create("admin", "long password"); err == nil || errors.Is(err, ErrAdminExists) {
			t.Fatal("treated corrupt file as usable")
		}
		body, err := os.ReadFile(s.path)
		if err != nil || string(body) != payload {
			t.Fatal("replaced corrupt credential file")
		}
	}
}

func TestAdministratorRejectsSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unprivileged symlink creation depends on Windows configuration")
	}
	dir := t.TempDir()
	s, err := OpenAdminStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "missing"), s.path); err != nil {
		t.Fatal(err)
	}
	if configured, err := s.Configured(); err == nil || configured {
		t.Fatal("treated dangling credential symlink as uninitialized")
	}
}

func TestConcurrentAdministratorCreation(t *testing.T) {
	dir := t.TempDir()
	const workers = 4
	start := make(chan struct{})
	results := make(chan error, workers)
	for i := range workers {
		go func() {
			s, err := OpenAdminStore(dir)
			<-start
			if err == nil {
				err = s.Create(fmt.Sprintf("admin%d", i), "long test password")
			}
			results <- err
		}()
	}
	close(start)
	var created int
	for range workers {
		switch err := <-results; {
		case err == nil:
			created++
		case errors.Is(err, ErrAdminExists):
		default:
			t.Fatal(err)
		}
	}
	if created != 1 {
		t.Fatalf("created %d administrators", created)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatal("expected a single published credential record")
	}
}
