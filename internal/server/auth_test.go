package server

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const testCredentials = `{"username":"admin","password":"test-only-password"}`

func authRequest(h http.Handler, method, path, body string, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "/api/v1/"+path, strings.NewReader(body))
	if cookie != nil {
		r.AddCookie(cookie)
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	res := httptest.NewRecorder()
	h.ServeHTTP(res, r)
	return res
}

func signedInHandler(t *testing.T, s *Server) http.Handler {
	t.Helper()
	h := s.Handler()
	setup := authRequest(h, "POST", "auth/setup", testCredentials, nil, nil)
	if setup.Code != 204 || len(setup.Result().Cookies()) != 1 {
		t.Fatalf("test administrator setup: %d %s", setup.Code, setup.Body.String())
	}
	cookie := setup.Result().Cookies()[0]
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.AddCookie(cookie)
		h.ServeHTTP(w, r)
	})
}

func checkAuthRequest(t *testing.T, h http.Handler, want int, method, path, body string, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	res := authRequest(h, method, path, body, cookie, headers)
	if res.Code != want {
		t.Fatalf("%s %s status %d, expected %d: %s", method, path, res.Code, want, res.Body.String())
	}
	return res
}

func authResponseCookie(t *testing.T, res *httptest.ResponseRecorder) *http.Cookie {
	t.Helper()
	cookies := res.Result().Cookies()
	if len(cookies) != 1 || cookies[0].Name != sessionCookie {
		t.Fatal("expected one Runwake session cookie")
	}
	return cookies[0]
}

func TestAdminSessionLifecycle(t *testing.T) {
	s, _, _, _ := newTestServer(t, "")
	h := s.Handler()
	check := func(want int, method, path, body string, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		return checkAuthRequest(t, h, want, method, path, body, cookie, headers)
	}
	status := func(cookie *http.Cookie, setup, authenticated bool) {
		t.Helper()
		res := check(200, "GET", "auth/status", "", cookie, nil)
		var result map[string]bool
		if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil || len(result) != 3 || result["setup_required"] != setup || result["setup_token_required"] || result["authenticated"] != authenticated {
			t.Fatalf("status: %s", res.Body)
		}
		if res.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("status must not be cached")
		}
	}
	status(nil, true, false)
	check(200, "GET", "health", "", nil, nil)
	check(401, "GET", "settings", "", nil, map[string]string{"Authorization": "Bearer "})
	check(401, "POST", "connections", "{}", nil, nil)
	check(403, "POST", "auth/setup", testCredentials, nil, map[string]string{"Origin": "https://example.com"})
	check(403, "POST", "auth/setup", testCredentials, nil, map[string]string{"Sec-Fetch-Site": "same-site"})
	check(400, "POST", "auth/setup", `{"username":"admin","password":"short"}`, nil, nil)
	check(400, "POST", "auth/setup", `{"username":"admin","password":"            "}`, nil, nil)
	res := check(204, "POST", "auth/setup", testCredentials, nil, map[string]string{"Origin": "https://example.com", "X-Forwarded-Proto": "https"})
	cookie := res.Result().Cookies()[0]
	if !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode || cookie.MaxAge <= 0 {
		t.Fatal("missing security attributes")
	}
	status(cookie, false, true)
	status(nil, false, false)
	check(409, "POST", "auth/setup", testCredentials, nil, nil)
	check(200, "GET", "connections", "", cookie, nil)
	check(401, "GET", "connections", "", nil, nil)
	check(401, "GET", "workloads/stream", "", nil, nil)
	check(401, "GET", "settings", "", nil, map[string]string{"Authorization": "Bearer "})
	check(403, "PUT", "settings", "{}", cookie, map[string]string{"Origin": "https://other.example.com"})
	check(403, "POST", "auth/logout", "", cookie, map[string]string{"Sec-Fetch-Site": "cross-site"})
	check(204, "POST", "auth/logout", "", cookie, nil)
	status(cookie, false, false)
	check(401, "GET", "settings", "", cookie, nil)
	check(401, "POST", "auth/login", `{"username":"wrong","password":"test-only-password"}`, nil, nil)
	res = check(204, "POST", "auth/login", testCredentials, nil, nil)
	newCookie := res.Result().Cookies()[0]
	if cookie.Value == newCookie.Value {
		t.Fatal("session identifier reused")
	}
	check(200, "GET", "settings", "", newCookie, nil)
	// Move the server-side deadline into the past while the client retains the cookie.
	key := sha256.Sum256([]byte(newCookie.Value))
	s.auth.mu.Lock()
	session := s.auth.sessions[key]
	session.expires = time.Now().Add(-time.Second)
	s.auth.sessions[key] = session
	s.auth.mu.Unlock()
	check(401, "GET", "settings", "", newCookie, nil)
}

func TestAdminSessionSurvivesRestartAndLogout(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	h := s.Handler()
	secure := map[string]string{"X-Forwarded-Proto": "https", "Origin": "https://example.com"}
	setup := checkAuthRequest(t, h, 204, "POST", "auth/setup", testCredentials, nil, secure)
	setupCookie := authResponseCookie(t, setup)
	login := checkAuthRequest(t, h, 204, "POST", "auth/login", testCredentials, setupCookie, secure)
	cookie := authResponseCookie(t, login)
	if cookie.Value == setupCookie.Value || !cookie.Secure || !cookie.HttpOnly || cookie.SameSite != http.SameSiteStrictMode || cookie.Path != "/" || cookie.MaxAge != int(sessionTTL.Seconds()) {
		t.Fatal("login did not rotate the session and set secure cookie attributes")
	}
	otherCookie := authResponseCookie(t, checkAuthRequest(t, h, 204, "POST", "auth/login", testCredentials, nil, secure))

	restarted, _, _, _ := newTestServerInDataDir(t, state.Dir(), "")
	h = restarted.Handler()
	res := checkAuthRequest(t, h, 200, "GET", "auth/status", "", cookie, secure)
	var status struct {
		Authenticated bool `json:"authenticated"`
		SetupRequired bool `json:"setup_required"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &status); err != nil || !status.Authenticated || status.SetupRequired {
		t.Fatalf("auth status after restart: %s", res.Body)
	}
	checkAuthRequest(t, h, 200, "GET", "settings", "", cookie, secure)
	checkAuthRequest(t, h, 401, "GET", "settings", "", setupCookie, secure)
	checkAuthRequest(t, h, 403, "POST", "auth/logout", "", cookie, map[string]string{"X-Forwarded-Proto": "https", "Origin": "https://other.example.com"})
	checkAuthRequest(t, h, 200, "GET", "settings", "", cookie, secure)
	logout := checkAuthRequest(t, h, 204, "POST", "auth/logout", "", cookie, secure)
	cleared := authResponseCookie(t, logout)
	if cleared.MaxAge >= 0 || cleared.Value != "" || !cleared.Secure {
		t.Fatal("logout did not clear the secure cookie")
	}
	checkAuthRequest(t, h, 401, "GET", "settings", "", cookie, secure)

	restarted, _, _, _ = newTestServerInDataDir(t, state.Dir(), "")
	h = restarted.Handler()
	checkAuthRequest(t, h, 401, "GET", "settings", "", cookie, secure)
	checkAuthRequest(t, h, 200, "GET", "settings", "", otherCookie, secure)
}

func TestPersistedSessionExpiresAtOriginalDeadline(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	cookie := authResponseCookie(t, checkAuthRequest(t, s.Handler(), 204, "POST", "auth/setup", testCredentials, nil, nil))
	deadlineOf := func(s *Server) time.Time {
		t.Helper()
		var deadline time.Time
		checkAuthRequest(t, s.auth.middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			deadline, _ = r.Context().Deadline()
			w.WriteHeader(http.StatusNoContent)
		})), 204, "GET", "settings", "", cookie, nil)
		if deadline.IsZero() {
			t.Fatal("authenticated request has no session deadline")
		}
		return deadline
	}
	deadline := deadlineOf(s)
	restarted, _, _, _ := newTestServerInDataDir(t, state.Dir(), "")
	if !deadlineOf(restarted).Equal(deadline) {
		t.Fatal("restart changed the original session deadline")
	}

	path := filepath.Join(state.Dir(), "sessions.json")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		t.Fatal("session file is accessible to other users")
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(body, []byte(cookie.Value)) {
		t.Fatal("raw session cookie was persisted")
	}
	var file sessionFile
	if decodeErr := json.Unmarshal(body, &file); decodeErr != nil {
		t.Fatal(decodeErr)
	}
	if len(file.Sessions) != 1 || !file.Sessions[0].Expires.Equal(deadline) {
		t.Fatal("session file did not retain the original deadline")
	}
	digest := sha256.Sum256([]byte(cookie.Value))
	if file.Sessions[0].Key != hex.EncodeToString(digest[:]) {
		t.Fatal("session file did not store the cookie digest")
	}
	checkAuthRequest(t, restarted.Handler(), 401, "GET", "settings", "", &http.Cookie{Name: sessionCookie, Value: file.Sessions[0].Key}, nil)
	file.Sessions[0].Expires = time.Now().Add(-time.Minute)
	updated, err := json.Marshal(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, updated, 0o600); err != nil {
		t.Fatal(err)
	}
	restarted, _, _, _ = newTestServerInDataDir(t, state.Dir(), "")
	checkAuthRequest(t, restarted.Handler(), 401, "GET", "settings", "", cookie, nil)
}

func TestPersistedSessionInvalidAfterAdminReset(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	cookie := authResponseCookie(t, checkAuthRequest(t, s.Handler(), 204, "POST", "auth/setup", testCredentials, nil, nil))
	if err := os.Remove(filepath.Join(state.Dir(), "administrator.json")); err != nil {
		t.Fatal(err)
	}
	restarted, _, _, _ := newTestServerInDataDir(t, state.Dir(), "")
	h := restarted.Handler()
	checkAuthRequest(t, h, 401, "GET", "settings", "", cookie, nil)
	replacement := authResponseCookie(t, checkAuthRequest(t, h, 204, "POST", "auth/setup", testCredentials, nil, nil))
	checkAuthRequest(t, h, 401, "GET", "settings", "", cookie, nil)

	restarted, _, _, _ = newTestServerInDataDir(t, state.Dir(), "")
	h = restarted.Handler()
	checkAuthRequest(t, h, 401, "GET", "settings", "", cookie, nil)
	checkAuthRequest(t, h, 200, "GET", "settings", "", replacement, nil)
}

func TestSessionWriteFailureCanBeRetried(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	h := s.Handler()
	cookie := authResponseCookie(t, checkAuthRequest(t, h, 204, "POST", "auth/setup", testCredentials, nil, nil))
	path := filepath.Join(state.Dir(), "sessions.json")
	backup := path + ".backup"
	if err := os.Rename(path, backup); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	login := checkAuthRequest(t, h, 500, "POST", "auth/login", testCredentials, cookie, nil)
	checkAuthRequest(t, h, 200, "GET", "settings", "", cookie, nil)
	logout := checkAuthRequest(t, h, 500, "POST", "auth/logout", "", cookie, nil)
	if len(login.Result().Cookies()) != 0 || len(logout.Result().Cookies()) != 0 {
		t.Fatal("failed session changes sent a cookie")
	}
	checkAuthRequest(t, h, 401, "GET", "settings", "", cookie, nil)

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(backup, path); err != nil {
		t.Fatal(err)
	}
	checkAuthRequest(t, h, 204, "POST", "auth/logout", "", cookie, nil)
	restarted, _, _, _ := newTestServerInDataDir(t, state.Dir(), "")
	checkAuthRequest(t, restarted.Handler(), 401, "GET", "settings", "", cookie, nil)
}

func TestLegacyTokenClaimAndMachineAccess(t *testing.T) {
	const token = "old-configured-token"
	mac := hmac.New(sha256.New, []byte(token))
	_, _ = mac.Write([]byte("runwake-session-v1"))
	old := &http.Cookie{Name: sessionCookie, Value: base64.RawURLEncoding.EncodeToString(mac.Sum(nil))}
	for _, viaCookie := range []bool{false, true} {
		s, _, _, _ := newTestServer(t, token)
		h := s.Handler()
		for _, cookie := range []*http.Cookie{nil, old} {
			res := authRequest(h, "GET", "auth/status", "", cookie, nil)
			var body map[string]bool
			if json.Unmarshal(res.Body.Bytes(), &body) != nil || !body["setup_required"] || body["authenticated"] || body["setup_token_required"] != (cookie == nil) {
				t.Fatalf("claim status: %s", res.Body)
			}
			res = authRequest(h, "GET", "settings", "", cookie, map[string]string{"Authorization": "Bearer " + token})
			if res.Code != 401 {
				t.Fatal("unclaimed account could access application")
			}
		}
		res := authRequest(h, "POST", "auth/setup", testCredentials, nil, nil)
		if res.Code != 401 {
			t.Fatal("unprotected legacy claim")
		}
		data := strings.TrimSuffix(testCredentials, "}") + `,"token":"old-configured-token"}`
		var claimCookie *http.Cookie
		if viaCookie {
			claimCookie = old
			data = testCredentials
		}
		res = authRequest(h, "POST", "auth/setup", data, claimCookie, nil)
		if res.Code != 204 {
			t.Fatalf("legacy claim failed: %d %s", res.Code, res.Body)
		}
		res = authRequest(h, "GET", "settings", "", old, nil)
		if res.Code != 401 {
			t.Fatal("legacy cookie retained access")
		}
		res = authRequest(h, "POST", "auth/login", `{"token":"old-configured-token"}`, nil, nil)
		if res.Code != 400 || len(res.Result().Cookies()) != 0 {
			t.Fatal("legacy login retained access")
		}
		res = authRequest(h, "GET", "settings", "", nil, map[string]string{"Authorization": "Bearer " + token})
		if res.Code != 200 {
			t.Fatal("configured machine token denied")
		}
	}
}

func TestLogoutCancelsInFlightSession(t *testing.T) {
	s, state, _, _ := newTestServer(t, "")
	h := s.Handler()
	setup := authRequest(h, "POST", "auth/setup", testCredentials, nil, nil)
	if setup.Code != http.StatusNoContent || len(setup.Result().Cookies()) != 1 {
		t.Fatalf("setup failed: %d", setup.Code)
	}
	cookie := setup.Result().Cookies()[0]
	s, _, _, _ = newTestServerInDataDir(t, state.Dir(), "")
	h = s.Handler()
	started := make(chan context.Context, 1)
	handler := s.auth.middleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { started <- r.Context(); <-r.Context().Done() }))
	go authRequest(handler, "GET", "workloads/stream", "", cookie, nil)
	var ctx context.Context
	select {
	case ctx = <-started:
	case <-time.After(time.Second):
		t.Fatal("signed-in request did not reach stream handler")
	}
	authRequest(h, "POST", "auth/logout", "", cookie, nil)
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("stream retained access after logout")
	}
}
