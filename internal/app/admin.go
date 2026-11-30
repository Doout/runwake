package app

import (
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/Doout/runwake/internal/store"
)

func bootstrapAdmin(admin *store.AdminStore) error {
	configured, err := admin.Configured()
	if err != nil || configured {
		return err
	}

	username := os.Getenv("RUNWAKE_ADMIN_USERNAME")
	if strings.TrimSpace(username) == "" {
		return nil
	}
	password := os.Getenv("RUNWAKE_ADMIN_PASSWORD")
	passwordFile := os.Getenv("RUNWAKE_ADMIN_PASSWORD_FILE")
	if strings.TrimSpace(passwordFile) != "" {
		if strings.TrimSpace(password) != "" {
			return errors.New("initial admin accepts only one of RUNWAKE_ADMIN_PASSWORD or RUNWAKE_ADMIN_PASSWORD_FILE")
		}
		password, err = readAdminPasswordFile(passwordFile)
		if err != nil {
			return err
		}
	}
	if strings.TrimSpace(password) == "" {
		return nil
	}
	if err := admin.Create(username, password); err != nil && !errors.Is(err, store.ErrAdminExists) {
		return fmt.Errorf("provision initial admin: %w", err)
	}
	return nil
}

func readAdminPasswordFile(path string) (string, error) {
	file, err := os.Open(path) //nolint:gosec // The operator supplies the mounted secret path.
	if err != nil {
		return "", errors.New("could not open RUNWAKE_ADMIN_PASSWORD_FILE")
	}
	defer func() { _ = file.Close() }()
	const maxFileBytes = store.MaxAdminPasswordBytes + 2 // Allow a trailing CRLF.
	data, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	if err != nil {
		return "", errors.New("could not read RUNWAKE_ADMIN_PASSWORD_FILE")
	}
	if len(data) > maxFileBytes {
		return "", errors.New("RUNWAKE_ADMIN_PASSWORD_FILE is too large")
	}
	password, trailingLF := strings.CutSuffix(string(data), "\n")
	if trailingLF {
		password = strings.TrimSuffix(password, "\r")
	}
	return password, nil
}
