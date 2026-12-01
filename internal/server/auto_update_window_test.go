package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
)

func TestAutoUpdateWindowAPI(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	c := model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	h := signedInHandler(t, s)
	request := func(method, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "/api/v1/connections/host/docker/auto-update-window", strings.NewReader(body))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s %s: got %d: %s", method, body, rec.Code, rec.Body.String())
		}
		return rec
	}
	request(http.MethodPut, `{}`, http.StatusBadRequest)
	request(http.MethodPut, `{"window":{"start":"25:00","end":"02:00","timezone":"UTC"}}`, http.StatusBadRequest)
	request(http.MethodPut, `{"window":{"start":"23:00","end":"02:00","timezone":"UTC","extra":true}}`, http.StatusBadRequest)
	request(http.MethodPut, `{"window":{"start":"23:00","end":"02:00","timezone":"UTC"}}`, http.StatusOK)
	rec := request(http.MethodGet, "", http.StatusOK)
	var got autoUpdateWindowResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.Window == nil || got.Window.Start != "23:00" {
		t.Fatalf("got %+v, %v", got, err)
	}
	request(http.MethodPut, `{"window":null}`, http.StatusOK)
	rec = request(http.MethodGet, "", http.StatusOK)
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || got.Window != nil {
		t.Fatalf("got %+v, %v", got, err)
	}
	c, _ = state.GetConnection("host")
	c.AccessMode = model.AccessReadOnly
	if err := state.SaveConnection(c); err != nil {
		t.Fatal(err)
	}
	request(http.MethodPut, `{"window":null}`, http.StatusForbidden)
}
