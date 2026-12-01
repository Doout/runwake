package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Doout/runwake/internal/dockerapi"
	"github.com/Doout/runwake/internal/imageregistry"
	"github.com/Doout/runwake/internal/model"
	"github.com/Doout/runwake/internal/provider"
	"github.com/Doout/runwake/internal/store"
)

type imageUpdateEngine struct {
	fakeProvider
	live           imageregistry.Identity
	appliedTargets []dockerapi.ImageUpdateTarget
}

func (e *imageUpdateEngine) ProviderFor(model.Connection) (provider.Provider, error) { return e, nil }
func (e *imageUpdateEngine) RegistryImageIdentity(context.Context, string) (imageregistry.Identity, error) {
	return e.live, nil
}
func (e *imageUpdateEngine) UpdateContainerImage(_ context.Context, _ string, target dockerapi.ImageUpdateTarget) (string, error) {
	e.appliedTargets = append(e.appliedTargets, target)
	return strings.Repeat("b", 64), nil
}
func TestImageUpdateRequiresLiveIdentityManageAndConfirmation(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	old, target := "sha256:"+strings.Repeat("1", 64), "sha256:"+strings.Repeat("2", 64)
	engine := &imageUpdateEngine{live: imageregistry.Identity{Running: true, ObservedID: old, Reference: "local.example/app:stable"}}
	s.factory = engine
	for _, access := range []string{model.AccessManage, model.AccessReadOnly} {
		if err := state.SaveConnection(model.Connection{ID: access, Name: access, AccessMode: access, Kind: model.ConnectionDocker, Mode: model.ModeDirect, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}); err != nil {
			t.Fatal(err)
		}
	}
	h := signedInHandler(t, s)
	id := strings.Repeat("a", 64)
	for _, tc := range []struct {
		name, access, container, ref, tag, observed string
		confirmed, locked                           bool
		status                                      int
	}{
		{"read-only", model.AccessReadOnly, id, engine.live.Reference, "stable", old, true, false, 403},
		{"ambiguous id", model.AccessManage, id[:12], engine.live.Reference, "stable", old, true, false, 400},
		{"unconfirmed", model.AccessManage, id, engine.live.Reference, "stable", old, false, false, 400},
		{"changed ref", model.AccessManage, id, "other:stable", "stable", old, true, false, 409},
		{"changed image", model.AccessManage, id, engine.live.Reference, "stable", target, true, false, 409},
		{"wrong local tag", model.AccessManage, id, engine.live.Reference, "testing", old, true, false, 409},
		{"concurrent lifecycle", model.AccessManage, id, engine.live.Reference, "stable", old, true, true, 423},
		{"confirmed local", model.AccessManage, id, engine.live.Reference, "stable", old, true, false, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			if tc.locked {
				release, ok := s.lockDockerMutation(w, model.Connection{ID: "another-saved-connection", Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}, false)
				if !ok {
					t.Fatal("cannot acquire shared lock")
				}
				defer release()
			}
			body, err := json.Marshal(map[string]any{"confirmed": tc.confirmed, "reference": tc.ref, "source": "local_tag", "observed_image_id": tc.observed, "target_tag": tc.tag, "target_image_id": target})
			if err != nil {
				t.Fatal(err)
			}
			route := fmt.Sprintf("/api/v1/connections/%s/docker/containers/%s/update", tc.access, tc.container)
			h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, route, strings.NewReader(string(body))))
			if w.Code != tc.status {
				t.Fatal(w.Code, w.Body.String())
			}
		})
	}
	if len(engine.appliedTargets) != 1 || engine.appliedTargets[0].ConfigID != target || engine.appliedTargets[0].Reference != engine.live.Reference {
		t.Fatal(engine.appliedTargets)
	}
	release, ok := s.lockDockerMutation(httptest.NewRecorder(), model.Connection{ID: "another-saved-connection", Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}, true)
	if !ok {
		t.Fatal("could not acquire mutation lock")
	}
	defer release()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v1/connections/manage/docker/containers/"+id+"/restart", nil))
	if w.Code != 423 || len(engine.restarted) != 0 {
		t.Fatal(w.Code, engine.restarted)
	}
}

type manualPolicyResolver struct{ scheduleChecker }

func (r *manualPolicyResolver) ResolveUpdate(_ context.Context, _ string, id imageregistry.Identity, tag, _ string) (string, string, error) {
	candidate := strings.TrimSuffix(id.Reference, ":stable") + ":" + tag
	return candidate, "sha256:" + strings.Repeat("d", 64), nil
}

func TestManualUpdateEnrollmentFollowsOnlyOriginalTag(t *testing.T) {
	for _, tag := range []string{"stable", "v2"} {
		t.Run(tag, func(t *testing.T) {
			s, state, _, _ := newTestServer(t, "")
			conn := model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}
			if err := state.SaveConnection(conn); err != nil {
				t.Fatal(err)
			}
			conn, _ = state.GetConnection(conn.ID)
			s.updateNow = func() time.Time { return time.Date(2030, 1, 2, 12, 0, 0, 0, time.UTC) }
			if err := state.SetAutoUpdateWindow(conn, &model.AutoUpdateWindow{Start: "01:00", End: "02:00", Timezone: "UTC"}); err != nil {
				t.Fatal(err)
			}
			oldID, newID := strings.Repeat("a", 64), strings.Repeat("b", 64)
			ref, image := "nginx:stable", "sha256:"+strings.Repeat("1", 64)
			engine := &autoEnrollmentTestProvider{ids: map[string]string{oldID: "web"}}
			engine.live = imageregistry.Identity{Running: true, ObservedID: image, Reference: ref}
			s.factory, s.registry = engine, &manualPolicyResolver{}
			h := signedInHandler(t, s)
			autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, true, oldID)
			body, err := json.Marshal(imageUpdateRequest{Confirmed: true, Reference: ref, ObservedID: image, Tag: tag, Config: "sha256:" + strings.Repeat("2", 64), Source: "registry"})
			if err != nil {
				t.Fatal(err)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v1/connections/host/docker/containers/"+oldID+"/update", strings.NewReader(string(body))))
			if w.Code != http.StatusOK {
				t.Fatal(w.Code, w.Body.String())
			}
			policy := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false)
			if tag == "stable" {
				if len(policy.Enrolled) != 1 || policy.Enrolled[newID].Reference != ref {
					t.Fatalf("policy did not transfer: %+v", policy.Enrolled)
				}
			} else if len(policy.Enrolled) != 0 || !strings.Contains(w.Body.String(), "tag changed") {
				t.Fatalf("tag change should end enrollment: %+v %s", policy.Enrolled, w.Body)
			}
		})
	}
}

type schedulerVerificationRuntime struct{ autoEnrollmentTestProvider }

func (p *schedulerVerificationRuntime) ProviderFor(model.Connection) (provider.Provider, error) {
	return p, nil
}
func (p *schedulerVerificationRuntime) AutoUpdateIdentities(_ context.Context, ids []string) (map[string]dockerapi.AutoUpdateContainer, error) {
	return map[string]dockerapi.AutoUpdateContainer{ids[0]: {Identity: p.live, Name: "web", ComposeProject: "shop"}}, nil
}

type changedRegistryTarget struct{ scheduleChecker }

func (r *changedRegistryTarget) ResolveUpdate(_ context.Context, _ string, _ imageregistry.Identity, _, _ string) (string, string, error) {
	return "nginx:v2", "sha256:" + strings.Repeat("d", 64), nil
}

func TestScheduledUpdatesRequireVerifiedSameTagAndFreshIdentity(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	conn := model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/test.sock"}}
	if err := state.SaveConnection(conn); err != nil {
		t.Fatal(err)
	}
	conn, _ = state.GetConnection(conn.ID)
	oldID := strings.Repeat("a", 64)
	image := "sha256:" + strings.Repeat("1", 64)
	engine := &schedulerVerificationRuntime{}
	engine.ids = map[string]string{oldID: "web"}
	engine.live = imageregistry.Identity{Running: true, ObservedID: image, Reference: "nginx:stable"}
	s.factory, s.registry = engine, &changedRegistryTarget{}
	h := signedInHandler(t, s)
	autoEnrollmentTestRequest(t, h, http.MethodPut, http.StatusOK, true, oldID)
	target := "sha256:" + strings.Repeat("2", 64)
	result := imageregistry.Result{Status: "current", Source: "registry", ObservedID: image, Reference: engine.live.Reference, NewerTag: "v2", NewerTagImageID: target}
	apply := func() {
		s.applyScheduledImageUpdates(context.Background(), conn, map[string]imageregistry.Result{oldID: result}, nil)
	}
	apply()
	policy := autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false)
	if policy.Enrolled[oldID].LastAttemptAt != nil {
		t.Fatal("newer tag triggered automatic update attempt")
	}
	result.Status, result.RegistryID = "update_available", target
	result.Source = "local_tag"
	apply()
	policy = autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false)
	if policy.Enrolled[oldID].LastAttemptAt != nil {
		t.Fatal("local image triggered automatic update attempt")
	}
	result.Source = "registry"
	apply()
	policy = autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false)
	if policy.Enrolled[oldID].Status != "failed" || !strings.Contains(policy.Enrolled[oldID].Detail, "registry target changed") {
		t.Fatal(policy.Enrolled)
	}
	engine.live.ObservedID = "sha256:" + strings.Repeat("f", 64)
	apply()
	policy = autoEnrollmentTestRequest(t, h, http.MethodGet, http.StatusOK, false)
	if len(engine.appliedTargets) != 0 || !strings.Contains(policy.Enrolled[oldID].Detail, "running image changed") {
		t.Fatal(engine.appliedTargets, policy.Enrolled)
	}

	page, err := state.ScheduledUpdateHistory(store.ScheduledUpdateHistoryQuery{ConnectionID: conn.ID})
	if err != nil || len(page.Attempts) != 2 {
		t.Fatalf("verification failures: %+v, %v", page, err)
	}
	for _, attempt := range page.Attempts {
		if attempt.Outcome != store.ScheduledUpdateFailed || attempt.PreviousDigest != image || attempt.PreviousDigestType != "docker_image_id" || attempt.AttemptedDigest != target || attempt.AttemptedDigestType != "oci_config_digest" || attempt.ReplacementContainerID != "" || attempt.ComposeProject != "shop" || attempt.WorkloadName != "web" {
			t.Errorf("incorrect verification failure: %+v", attempt)
		}
	}
	// A verified candidate cannot be applied if the journal cannot accept it.
	engine.live.ObservedID = image
	s.registry = &manualPolicyResolver{}
	journal := filepath.Join(state.Dir(), "scheduled-update-history.json")
	if err := os.Remove(journal); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(journal, 0700); err != nil {
		t.Fatal(err)
	}
	apply()
	if len(engine.appliedTargets) != 0 {
		t.Fatal("could not persist attempt but still invoked Docker")
	}
}

type recoveryHistoryRuntime struct {
	schedulerVerificationRuntime
	apply func() (string, error)
}

func (p *recoveryHistoryRuntime) UpdateContainerImage(context.Context, string, dockerapi.ImageUpdateTarget) (string, error) {
	return p.apply()
}

func TestScheduledUpdateRecordsDockerRecovery(t *testing.T) {
	for _, tc := range []struct {
		name    string
		err     error
		outcome store.ScheduledUpdateOutcome
	}{
		{"restored", &dockerapi.ImageUpdateRecoveryError{Cause: errors.New("sensitive daemon response"), Restored: true}, store.ScheduledUpdateRolledBack},
		{"uncertain", &dockerapi.ImageUpdateRecoveryError{Cause: errors.New("sensitive daemon response")}, store.ScheduledUpdateIncomplete},
		{"failed", errors.New("sensitive daemon response"), store.ScheduledUpdateFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, state, _, _ := newTestServer(t, "")
			c := model.Connection{ID: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/history.sock"}}
			if err := state.SaveConnection(c); err != nil {
				t.Fatal(err)
			}
			c, _ = state.GetConnection(c.ID)
			id := strings.Repeat("a", 64)
			image := "sha256:" + strings.Repeat("1", 64)
			runtime := &recoveryHistoryRuntime{}
			runtime.live = imageregistry.Identity{Running: true, Reference: "nginx:stable", ObservedID: image}
			query := store.ScheduledUpdateHistoryQuery{ConnectionID: c.ID}
			runtime.apply = func() (string, error) {
				page, err := state.ScheduledUpdateHistory(query)
				if err != nil || len(page.Attempts) != 1 || page.Attempts[0].Outcome != store.ScheduledUpdateRunning {
					t.Fatalf("expected a journaled attempt before mutation: %+v, %v", page, err)
				}
				return "", tc.err
			}
			s.registry = &manualPolicyResolver{}
			_, err := state.AutoUpdateEnrollments(c, func(m map[string]store.AutoUpdateEnrollment) error {
				m[id] = store.AutoUpdateEnrollment{Reference: runtime.live.Reference}
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			finding := imageregistry.Result{Reference: runtime.live.Reference, ObservedID: image, RegistryID: "sha256:" + strings.Repeat("2", 64)}
			if err = s.applyScheduledImageUpdate(context.Background(), c, runtime, id, finding); err != nil {
				t.Fatal(err)
			}
			page, err := state.ScheduledUpdateHistory(query)
			if err != nil || len(page.Attempts) != 1 {
				t.Fatalf("expected one attempt: %+v, %v", page, err)
			}
			entry := page.Attempts[0]
			if entry.Outcome != tc.outcome || entry.ReplacementContainerID != "" || strings.Contains(entry.Detail, "sensitive") {
				t.Fatalf("wrong recovery: %+v", entry)
			}
		})
	}
}

type manualHistoryRuntime struct {
	imageUpdateEngine
	apply func(dockerapi.ImageUpdateTarget) (string, error)
}

func (p *manualHistoryRuntime) ProviderFor(model.Connection) (provider.Provider, error) {
	return p, nil
}
func (p *manualHistoryRuntime) ManualUpdateIdentity(context.Context, string) (dockerapi.AutoUpdateContainer, error) {
	return dockerapi.AutoUpdateContainer{Identity: p.live, Name: "web", ComposeProject: "shop"}, nil
}
func (p *manualHistoryRuntime) UpdateContainerImage(_ context.Context, _ string, target dockerapi.ImageUpdateTarget) (string, error) {
	return p.apply(target)
}

type manualFailureResolver struct{ scheduleChecker }

func (*manualFailureResolver) ResolveUpdate(context.Context, string, imageregistry.Identity, string, string) (string, string, error) {
	return "", "", errors.New("sensitive registry response")
}

func TestManualUpdateHistoryEndpoint(t *testing.T) {
	for _, tc := range []struct {
		name, source, tag          string
		manifest, fail             bool
		wantType, wantPreviousType string
		status                     int
	}{
		{"registry changed tag", "registry", "v2", false, false, "oci_config_digest", "oci_config_digest", 200},
		{"local classic", "local_tag", "stable", false, false, "oci_config_digest", "oci_config_digest", 200},
		{"local manifest", "local_tag", "stable", true, false, "oci_manifest_digest", "oci_manifest_digest", 200},
		{"registry verification failed", "registry", "v2", false, true, "oci_config_digest", "oci_config_digest", 409},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, state, _, _ := newTestServer(t, "")
			conn := model.Connection{ID: "host", Name: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/manual-history.sock"}}
			if err := state.SaveConnection(conn); err != nil {
				t.Fatal(err)
			}
			id, replacement := strings.Repeat("a", 64), strings.Repeat("b", 64)
			old, target := "sha256:"+strings.Repeat("1", 64), "sha256:"+strings.Repeat("2", 64)
			identity := imageregistry.Identity{Running: true, Reference: "nginx:stable", ObservedID: old, ConfigID: old}
			if tc.manifest {
				identity.ConfigID = ""
				identity.ManifestID = "sha256:" + strings.Repeat("3", 64)
			}
			runtime := &manualHistoryRuntime{imageUpdateEngine: imageUpdateEngine{live: identity}}
			runtime.apply = func(_ dockerapi.ImageUpdateTarget) (string, error) {
				page, err := state.ScheduledUpdateHistory(store.ScheduledUpdateHistoryQuery{ConnectionID: conn.ID})
				if err != nil || len(page.Attempts) != 1 || page.Attempts[0].Outcome != store.ScheduledUpdateRunning {
					t.Fatalf("not journaled before mutation: %+v %v", page, err)
				}
				return replacement, nil
			}
			s.factory, s.registry = runtime, &manualPolicyResolver{}
			if tc.fail {
				s.registry = &manualFailureResolver{}
			}
			h := signedInHandler(t, s)
			body, _ := json.Marshal(imageUpdateRequest{Confirmed: true, Reference: identity.Reference, ObservedID: old, Tag: tc.tag, Config: target, Source: tc.source})
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v1/connections/host/docker/containers/"+id+"/update", strings.NewReader(string(body))))
			if w.Code != tc.status {
				t.Fatalf("status %d: %s", w.Code, w.Body)
			}
			page, err := state.ScheduledUpdateHistory(store.ScheduledUpdateHistoryQuery{ConnectionID: conn.ID})
			if err != nil || len(page.Attempts) != 1 {
				t.Fatalf("history: %+v %v", page, err)
			}
			entry := page.Attempts[0]
			if entry.Trigger != store.UpdateTriggerManual || entry.WorkloadName != "web" || entry.ComposeProject != "shop" || entry.ContainerID != id || entry.AttemptedDigest != target || entry.AttemptedDigestType != tc.wantType || entry.PreviousDigestType != tc.wantPreviousType {
				t.Fatalf("entry: %+v", entry)
			}
			if tc.fail {
				if entry.Outcome != store.ScheduledUpdateFailed || strings.Contains(entry.Detail, "sensitive") {
					t.Fatal(entry)
				}
			} else if entry.Outcome != store.ScheduledUpdateUpdated || entry.ReplacementContainerID != replacement {
				t.Fatal(entry)
			}
			if tc.tag == "v2" && !tc.fail && entry.AttemptedReference != "nginx:v2" {
				t.Fatal(entry)
			}
			filtered, err := state.ScheduledUpdateHistory(store.ScheduledUpdateHistoryQuery{ConnectionID: conn.ID, FailuresOnly: true})
			if err != nil || (len(filtered.Attempts) == 1) != tc.fail {
				t.Fatalf("failure filter: %+v %v", filtered, err)
			}
			c, _ := state.GetConnection(conn.ID)
			policies, err := s.autoUpdateEnrollments(c)
			if err != nil || len(policies) != 0 {
				t.Fatalf("unexpected enrollment: %+v %v", policies, err)
			}
		})
	}
}

func TestManualUpdateRecoveryAndJournalFailure(t *testing.T) {
	for _, tc := range []struct {
		name           string
		recovery       error
		journalBlocked bool
		outcome        store.ScheduledUpdateOutcome
		status         int
	}{
		{"rolled back", &dockerapi.ImageUpdateRecoveryError{Cause: errors.New("sensitive"), Restored: true}, false, store.ScheduledUpdateRolledBack, 502},
		{"incomplete", &dockerapi.ImageUpdateRecoveryError{Cause: errors.New("sensitive")}, false, store.ScheduledUpdateIncomplete, 502},
		{"journal unavailable", nil, true, "", 500},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, state, _, _ := newTestServer(t, "")
			conn := model.Connection{ID: "host", Kind: model.ConnectionDocker, Mode: model.ModeDirect, AccessMode: model.AccessManage, Docker: &model.DockerConnection{Endpoint: "unix:///tmp/manual-recovery.sock"}}
			if err := state.SaveConnection(conn); err != nil {
				t.Fatal(err)
			}
			id, old, target := strings.Repeat("a", 64), "sha256:"+strings.Repeat("1", 64), "sha256:"+strings.Repeat("2", 64)
			runtime := &manualHistoryRuntime{imageUpdateEngine: imageUpdateEngine{live: imageregistry.Identity{Running: true, Reference: "nginx:stable", ObservedID: old, ConfigID: old}}}
			called := false
			runtime.apply = func(_ dockerapi.ImageUpdateTarget) (string, error) { called = true; return "", tc.recovery }
			s.factory = runtime
			if tc.journalBlocked {
				if err := os.Mkdir(filepath.Join(state.Dir(), "scheduled-update-history.json"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			body, _ := json.Marshal(imageUpdateRequest{Confirmed: true, Reference: "nginx:stable", ObservedID: old, Tag: "stable", Config: target, Source: "local_tag"})
			w := httptest.NewRecorder()
			signedInHandler(t, s).ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v1/connections/host/docker/containers/"+id+"/update", strings.NewReader(string(body))))
			if w.Code != tc.status || called == tc.journalBlocked {
				t.Fatalf("status %d, called %v: %s", w.Code, called, w.Body)
			}
			if !tc.journalBlocked {
				page, err := state.ScheduledUpdateHistory(store.ScheduledUpdateHistoryQuery{ConnectionID: conn.ID, FailuresOnly: true})
				if err != nil || len(page.Attempts) != 1 || page.Attempts[0].Outcome != tc.outcome || strings.Contains(page.Attempts[0].Detail, "sensitive") {
					t.Fatalf("history %+v %v", page, err)
				}
			}
		})
	}
}
