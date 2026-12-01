package server

import (
	"errors"
	"net/http"
	"os"
	"strconv"

	"github.com/Doout/runwake/internal/store"
)

func (s *Server) handleScheduledUpdateHistory(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	params := r.URL.Query()
	var err error
	query := store.ScheduledUpdateHistoryQuery{
		ConnectionID: params.Get("connection_id"), Cursor: params.Get("cursor"),
		Trigger: store.UpdateTrigger(params.Get("trigger")),
	}
	if params.Has("limit") {
		query.Limit, err = strconv.Atoi(params.Get("limit"))
		if err != nil || query.Limit < 1 || query.Limit > store.ScheduledUpdateHistoryMaxPageSize {
			writeError(w, http.StatusBadRequest, "limit must be an integer between 1 and 100")
			return
		}
	}
	if params.Has("failures_only") {
		query.FailuresOnly, err = strconv.ParseBool(params.Get("failures_only"))
		if err != nil {
			writeError(w, http.StatusBadRequest, "failures_only must be a boolean")
			return
		}
	}
	page, err := s.state.ScheduledUpdateHistory(query)
	switch {
	case errors.Is(err, store.ErrScheduledUpdateHistoryTrigger):
		writeError(w, http.StatusBadRequest, "trigger must be manual or automatic")
	case errors.Is(err, store.ErrScheduledUpdateHistoryQuery):
		writeError(w, http.StatusBadRequest, "invalid history cursor for the selected filters")
	case errors.Is(err, os.ErrNotExist):
		writeError(w, http.StatusNotFound, "Docker connection not found")
	case err != nil:
		s.logger.Warn("could not read scheduled update history", "error", err)
		writeError(w, http.StatusInternalServerError, "Could not read scheduled update history")
	default:
		writeJSON(w, http.StatusOK, page)
	}
}
