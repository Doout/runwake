package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/Doout/runwake/internal/storage"
)

const (
	storageEndpoint    = "http://storage/v1/storage"
	maxStorageRequest  = 4 << 10
	maxStorageResponse = 256 << 10
	storageTimeout     = 5 * time.Second
)

type storageResponse struct {
	storage.Snapshot
	Backups []backupStatus `json:"backups"`
}

func newStorageClient(socket string) (*http.Client, error) {
	if socket == "" {
		return nil, nil
	}
	if !filepath.IsAbs(socket) || strings.ContainsRune(socket, 0) {
		return nil, errors.New("RUNWAKE_STORAGE_SOCKET requires an absolute Unix socket path")
	}
	return &http.Client{
		Timeout: storageTimeout,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", socket)
			},
			DisableKeepAlives:      true,
			DisableCompression:     true,
			MaxResponseHeaderBytes: 8 << 10,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}, nil
}

// handleStorage is registered behind the administrator authentication middleware.
func (s *Server) handleStorage(w http.ResponseWriter, r *http.Request) {
	if s.storageClient == nil {
		writeError(w, http.StatusNotFound, "storage management is disabled")
		return
	}
	method := http.MethodGet
	success := http.StatusOK
	var body io.Reader
	if r.Method == http.MethodPost {
		if origins := r.Header.Values("Origin"); len(origins) != 1 || origins[0] == "" {
			writeError(w, http.StatusForbidden, "storage mutations require a same-origin request")
			return
		}
		// The outer mutation middleware checks Origin against the request host and scheme.
		contentTypes := r.Header.Values("Content-Type")
		mediaType, _, mediaErr := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if mediaErr != nil || len(contentTypes) != 1 || mediaType != "application/json" {
			writeError(w, http.StatusUnsupportedMediaType, "storage actions require application/json")
			return
		}
		var action storage.Action
		incoming := http.MaxBytesReader(w, r.Body, maxStorageRequest)
		controller := http.NewResponseController(w)
		if err := controller.SetReadDeadline(time.Now().Add(storageTimeout)); err == nil {
			defer func() { _ = controller.SetReadDeadline(time.Time{}) }()
		}
		dec := json.NewDecoder(incoming)
		dec.DisallowUnknownFields()
		if dec.Decode(&action) != nil || dec.Decode(new(any)) != io.EOF {
			writeError(w, http.StatusBadRequest, "invalid storage action")
			return
		}
		if err := action.Validate(); err != nil {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		payload, err := json.Marshal(action)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "could not encode storage action")
			return
		}
		body = bytes.NewReader(payload)
		method = http.MethodPost
		success = http.StatusAccepted
	}
	request, err := http.NewRequestWithContext(r.Context(), method, storageEndpoint, body)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "could not prepare storage request")
		return
	}
	request.Header.Set("Accept", "application/json")
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}

	response, err := s.storageClient.Do(request)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "storage controller unavailable")
		return
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != success {
		writeStorageControllerError(w, response.StatusCode)
		return
	}
	payload, err := io.ReadAll(io.LimitReader(response.Body, maxStorageResponse+1))
	var snapshot *storage.Snapshot
	if err != nil || len(payload) > maxStorageResponse || json.Unmarshal(payload, &snapshot) != nil ||
		snapshot == nil || snapshot.Nodes == nil || snapshot.Volumes == nil {
		writeError(w, http.StatusBadGateway, "invalid storage controller response")
		return
	}
	backups := []backupStatus{}
	if s.backupStatusDir != "" {
		backups = listBackupStatus(s.backupStatusDir, time.Now())
	}
	writeJSON(w, success, storageResponse{Snapshot: *snapshot, Backups: backups})
}

func writeStorageControllerError(w http.ResponseWriter, status int) {
	switch status {
	case http.StatusBadRequest:
		writeError(w, status, "storage controller rejected the action")
	case http.StatusConflict:
		writeError(w, status, "storage action conflicts with the current state")
	case http.StatusServiceUnavailable:
		writeError(w, status, "storage controller unavailable")
	default:
		writeError(w, http.StatusBadGateway, "unexpected storage controller response")
	}
}
