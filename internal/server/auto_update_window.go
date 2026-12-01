package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/store"
)

type autoUpdateWindowResponse struct {
	Window *model.AutoUpdateWindow `json:"window"`
}

func (s *Server) handleAutoUpdateWindow(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	c, ok := s.state.GetConnection(r.PathValue("id"))
	if !ok || (c.Mode == model.ModeAgent && !s.remoteAgentsEnabled) {
		writeError(w, http.StatusNotFound, "connection not found")
		return
	}
	if !directDocker(c) {
		writeError(w, http.StatusBadRequest, "automatic updates require a direct Docker connection")
		return
	}
	if r.Method == http.MethodPut {
		if !c.CanManageDocker() {
			writeError(w, http.StatusForbidden, "Automatic updates require Manage access on a direct Docker connection")
			return
		}
		var req struct {
			Window json.RawMessage `json:"window"`
		}
		if !decodeJSON(w, r, 1024, &req) {
			return
		}
		if len(req.Window) == 0 {
			writeError(w, http.StatusBadRequest, "window is required")
			return
		}
		var window *model.AutoUpdateWindow
		if !bytes.Equal(bytes.TrimSpace(req.Window), []byte("null")) {
			var parsed model.AutoUpdateWindow
			decoder := json.NewDecoder(bytes.NewReader(req.Window))
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(&parsed); err != nil {
				writeError(w, http.StatusBadRequest, "invalid window")
				return
			}
			if err := parsed.Validate(); err != nil {
				writeError(w, http.StatusBadRequest, err.Error())
				return
			}
			window = &parsed
		}
		if err := s.state.SetAutoUpdateWindow(c, window); err != nil {
			if errors.Is(err, store.ErrAutoUpdateConnectionChanged) {
				writeError(w, http.StatusConflict, err.Error())
			} else {
				writeError(w, http.StatusInternalServerError, "Could not save automatic update window")
			}
			return
		}
		s.invalidateScheduledWindow(c.ID)
		writeJSON(w, http.StatusOK, autoUpdateWindowResponse{Window: window})
		return
	}
	window, err := s.state.AutoUpdateWindow(c)
	if errors.Is(err, store.ErrAutoUpdateConnectionChanged) {
		writeError(w, http.StatusConflict, err.Error())
		return
	}
	if err != nil {
		writeError(w, http.StatusInternalServerError, "Could not access automatic update window")
		return
	}
	writeJSON(w, http.StatusOK, autoUpdateWindowResponse{Window: window})
}
