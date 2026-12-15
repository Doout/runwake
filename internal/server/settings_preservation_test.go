package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/store"
)

func TestGeneralSettingsPreserveKubernetesDefaults(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	settings := state.Settings()
	settings.KubectlPath = "/custom/kubectl"
	settings.ExecPluginPolicy = "deny"
	settings.ExecPluginAllowlist = []string{"another-helper", "custom-helper"}
	if err := state.SaveSettings(settings); err != nil {
		t.Fatal(err)
	}

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPut, "/api/v1/settings", strings.NewReader(`{"default_tail_lines":400,"overview_metrics_interval_seconds":60,"selected_metrics_interval_seconds":5}`))
	s.handleSettingsPut(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("save settings: status %d: %s", recorder.Code, recorder.Body.String())
	}
	var got model.Settings
	if err := json.Unmarshal(recorder.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	settings.DefaultTailLines = 400
	settings.OverviewMetricsIntervalSeconds = 60
	settings.SelectedMetricsIntervalSeconds = 5
	if !reflect.DeepEqual(got, settings) {
		t.Fatalf("response settings = %+v, want %+v", got, settings)
	}
	reopened, err := store.Open(state.Dir(), model.DefaultSettings())
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Settings(); !reflect.DeepEqual(got, settings) {
		t.Fatalf("persisted settings = %+v, want %+v", got, settings)
	}
}
