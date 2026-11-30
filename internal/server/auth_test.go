package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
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

func TestAdminSessionLifecycle(t *testing.T) {
	s, _, _, _ := newTestServer(t, "")
	h := s.Handler()
	check := func(want int, method, path, body string, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		res := authRequest(h, method, path, body, cookie, headers)
		if res.Code != want {
			t.Fatalf("%s %s status %d, expected %d: %s", method, path, res.Code, want, res.Body.String())
		}
		return res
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
	s, _, _, _ := newTestServer(t, "")
	h := s.Handler()
	setup := authRequest(h, "POST", "auth/setup", testCredentials, nil, nil)
	if setup.Code != http.StatusNoContent || len(setup.Result().Cookies()) != 1 {
		t.Fatalf("setup failed: %d", setup.Code)
	}
	cookie := setup.Result().Cookies()[0]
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
