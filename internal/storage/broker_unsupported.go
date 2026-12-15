//go:build !linux && !darwin

package storage

import (
	"context"
	"errors"
)

func ServeController(context.Context, string, string, string) error {
	return errors.New("storage controller requires a Linux storage host")
}
