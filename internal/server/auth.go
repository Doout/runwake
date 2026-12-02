package server

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/Doout/runwake/internal/store"
)

const (
	sessionCookie = "runwake_session"
	sessionTTL    = 30 * 24 * time.Hour
	maxSessions   = 64
)

type session struct {
	ctx     context.Context
	stop    context.CancelFunc
	expires time.Time
	admin   [sha256.Size]byte
}

type auth struct {
	admin          *store.AdminStore
	token          string
	legacyCookie   string
	passwordChecks chan struct{}
	mu             sync.Mutex
	sessions       map[[sha256.Size]byte]session
	sessionPath    string
}

func newAuth(admin *store.AdminStore, token, dir string) (*auth, error) {
	path := filepath.Join(dir, "sessions.json")
	sessions, err := loadSessions(path)
	if err != nil {
		return nil, err
	}
	a := &auth{admin: admin, token: token, passwordChecks: make(chan struct{}, 2), sessions: sessions, sessionPath: path}
	fingerprint, err := admin.Fingerprint()
	if err != nil {
		return nil, err
	}
	if err := a.discardOtherAccounts(fingerprint); err != nil {
		return nil, err
	}
	if token != "" {
		mac := hmac.New(sha256.New, []byte(token))
		_, _ = mac.Write([]byte("runwake-session-v1"))
		a.legacyCookie = base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	}
	return a, nil
}

// discardOtherAccounts revokes sessions when the administrator record changes.
func (a *auth) discardOtherAccounts(fingerprint [sha256.Size]byte) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	next := make(map[[sha256.Size]byte]session, len(a.sessions))
	changed := false
	for key, current := range a.sessions {
		if fingerprint == ([sha256.Size]byte{}) || current.admin != fingerprint {
			changed = true
		} else {
			next[key] = current
		}
	}
	if !changed {
		return nil
	}
	current, err := a.admin.Fingerprint()
	if err != nil {
		return err
	}
	if current != fingerprint {
		return errors.New("administrator account changed")
	}
	for key, current := range a.sessions {
		if _, ok := next[key]; !ok {
			current.stop()
		}
	}
	if err := saveSessions(a.sessionPath, next); err != nil {
		return err
	}
	a.sessions = next
	return nil
}

func cookieValue(r *http.Request) string {
	if cookie, err := r.Cookie(sessionCookie); err == nil {
		return cookie.Value
	}
	return ""
}

func (a *auth) browserSession(r *http.Request) (session, bool) {
	key := sha256.Sum256([]byte(cookieValue(r)))
	a.mu.Lock()
	defer a.mu.Unlock()
	s, ok := a.sessions[key]
	if ok && s.ctx.Err() != nil {
		return session{}, false
	}
	if ok && !time.Now().Before(s.expires) {
		s.stop()
		delete(a.sessions, key)
		return session{}, false
	}
	return s, ok
}

func (a *auth) bearer(r *http.Request) bool {
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	return ok && strings.EqualFold(scheme, "bearer") && constantEqual(strings.TrimSpace(token), a.token)
}

func (a *auth) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s, signedIn := a.browserSession(r)
		if !signedIn && !a.bearer(r) {
			writeError(w, http.StatusUnauthorized, "authentication required")
			return
		}
		fingerprint, err := a.admin.Fingerprint()
		if err != nil {
			writeError(w, http.StatusInternalServerError, "administrator account unavailable")
			return
		}
		if signedIn && (fingerprint == ([sha256.Size]byte{}) || s.admin != fingerprint) {
			if err := a.discardOtherAccounts(fingerprint); err != nil {
				writeError(w, http.StatusInternalServerError, "could not revoke session")
				return
			}
		}
		if fingerprint == ([sha256.Size]byte{}) {
			writeError(w, http.StatusUnauthorized, "administrator setup required")
			return
		}
		if signedIn && s.admin != fingerprint {
			if !a.bearer(r) {
				writeError(w, http.StatusUnauthorized, "authentication required")
				return
			}
			signedIn = false
		}
		if signedIn {
			ctx, cancel := context.WithDeadline(r.Context(), s.expires)
			unsubscribe := context.AfterFunc(s.ctx, cancel) //nolint:contextcheck // Logout cancels the session independently of the request deadline.
			defer unsubscribe()
			defer cancel()
			next.ServeHTTP(w, r.WithContext(ctx))
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (a *auth) status(w http.ResponseWriter, r *http.Request) {
	fingerprint, err := a.admin.Fingerprint()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "administrator account unavailable")
		return
	}
	configured := fingerprint != ([sha256.Size]byte{})
	browser, signedIn := a.browserSession(r)
	if signedIn && (fingerprint == ([sha256.Size]byte{}) || browser.admin != fingerprint) {
		if err := a.discardOtherAccounts(fingerprint); err != nil {
			writeError(w, http.StatusInternalServerError, "could not revoke session")
			return
		}
	}
	signedIn = signedIn && browser.admin == fingerprint
	writeJSON(w, http.StatusOK, map[string]bool{
		"setup_required":       !configured,
		"setup_token_required": !configured && a.token != "" && !constantEqual(cookieValue(r), a.legacyCookie),
		"authenticated":        configured && signedIn,
	})
}

type credentials struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func readAuthRequest(w http.ResponseWriter, r *http.Request, request any) bool {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
	decoder.DisallowUnknownFields()
	if decoder.Decode(request) != nil || decoder.Decode(new(any)) != io.EOF {
		writeError(w, http.StatusBadRequest, "invalid authentication request")
		return false
	}
	return true
}

func (a *auth) acquirePasswordCheck(w http.ResponseWriter) bool {
	select {
	case a.passwordChecks <- struct{}{}:
		return true
	default:
		w.Header().Set("Retry-After", "1")
		writeError(w, http.StatusTooManyRequests, "authentication is busy, try again shortly")
		return false
	}
}

func (a *auth) setup(w http.ResponseWriter, r *http.Request) {
	var request struct {
		credentials
		Token string `json:"token"`
	}
	if !readAuthRequest(w, r, &request) {
		return
	}
	configured, err := a.admin.Configured()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "administrator account unavailable")
		return
	}
	if configured {
		writeError(w, http.StatusConflict, "administrator already configured")
		return
	}
	if a.token != "" && !constantEqual(request.Token, a.token) && !constantEqual(cookieValue(r), a.legacyCookie) {
		writeError(w, http.StatusUnauthorized, "invalid setup token")
		return
	}
	if !a.acquirePasswordCheck(w) {
		return
	}
	defer func() { <-a.passwordChecks }()
	switch err := a.admin.Create(request.Username, request.Password); {
	case err == nil:
		fingerprint, fingerprintErr := a.admin.Fingerprint()
		if fingerprintErr != nil || fingerprint == ([sha256.Size]byte{}) {
			writeError(w, http.StatusInternalServerError, "administrator account unavailable")
			return
		}
		a.startSession(w, r, fingerprint)
	case errors.Is(err, store.ErrAdminExists):
		writeError(w, http.StatusConflict, "administrator already configured")
	case errors.Is(err, store.ErrInvalidAdminCredentials):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "could not create administrator")
	}
}

func (a *auth) login(w http.ResponseWriter, r *http.Request) {
	var request credentials
	if !readAuthRequest(w, r, &request) || !a.acquirePasswordCheck(w) {
		return
	}
	defer func() { <-a.passwordChecks }()
	ok, fingerprint, err := a.admin.AuthenticateWithFingerprint(request.Username, request.Password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "administrator account unavailable")
		return
	}
	if !ok {
		writeError(w, http.StatusUnauthorized, "invalid username or password")
		return
	}
	a.startSession(w, r, fingerprint)
}

func (a *auth) startSession(w http.ResponseWriter, r *http.Request, fingerprint [sha256.Size]byte) {
	var secret [32]byte
	if _, err := rand.Read(secret[:]); err != nil {
		writeError(w, http.StatusInternalServerError, "could not start session")
		return
	}
	value := base64.RawURLEncoding.EncodeToString(secret[:])
	expires := time.Now().UTC().Add(sessionTTL)
	ctx, stop := context.WithCancel(context.Background())
	a.mu.Lock()
	currentFingerprint, err := a.admin.Fingerprint()
	if err != nil || currentFingerprint != fingerprint || fingerprint == ([sha256.Size]byte{}) {
		stop()
		a.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "administrator account unavailable")
		return
	}
	// Build the next state first; publish it only once it is durable.
	next := make(map[[sha256.Size]byte]session, len(a.sessions)+1)
	for key, current := range a.sessions {
		if current.ctx.Err() == nil && current.admin == fingerprint && time.Now().Before(current.expires) {
			next[key] = current
		}
	}
	delete(next, sha256.Sum256([]byte(cookieValue(r))))
	if len(next) >= maxSessions {
		var oldestKey [sha256.Size]byte
		var oldest session
		for key, current := range next {
			if oldest.ctx == nil || current.expires.Before(oldest.expires) {
				oldestKey, oldest = key, current
			}
		}
		delete(next, oldestKey)
	}
	next[sha256.Sum256([]byte(value))] = session{ctx: ctx, stop: stop, expires: expires, admin: fingerprint}
	if err := saveSessions(a.sessionPath, next); err != nil {
		stop()
		a.mu.Unlock()
		writeError(w, http.StatusInternalServerError, "could not start session")
		return
	}
	for key, old := range a.sessions {
		if _, ok := next[key]; !ok {
			old.stop()
		}
	}
	a.sessions = next
	a.mu.Unlock()
	setSessionCookie(w, r, value, int(sessionTTL.Seconds()))
	w.WriteHeader(http.StatusNoContent)
}

func (a *auth) logout(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	key := sha256.Sum256([]byte(cookieValue(r)))
	if current, ok := a.sessions[key]; ok {
		next := make(map[[sha256.Size]byte]session, len(a.sessions)-1)
		for k, value := range a.sessions {
			if k != key {
				next[k] = value
			}
		}
		err := saveSessions(a.sessionPath, next)
		current.stop()
		if err != nil {
			a.mu.Unlock()
			writeError(w, http.StatusInternalServerError, "could not revoke session")
			return
		}
		delete(a.sessions, key)
	}
	a.mu.Unlock()
	setSessionCookie(w, r, "", -1)
	w.WriteHeader(http.StatusNoContent)
}

func secureRequest(r *http.Request) bool {
	return r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https")
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, value string, age int) {
	http.SetCookie(w, &http.Cookie{Name: sessionCookie, Value: value, Path: "/", HttpOnly: true, Secure: secureRequest(r), SameSite: http.SameSiteStrictMode, MaxAge: age}) //nolint:gosec // Local HTTP is supported. HTTPS sessions use Secure.
}

func constantEqual(a, b string) bool {
	return b != "" && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

func sameOriginMutations(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions {
				site := r.Header.Get("Sec-Fetch-Site")
				origin := r.Header.Get("Origin")
				scheme := "http"
				if secureRequest(r) {
					scheme = "https"
				}
				if (site != "" && site != "same-origin" && site != "none") || (origin != "" && !strings.EqualFold(origin, scheme+"://"+r.Host)) {
					writeError(w, http.StatusForbidden, "cross-origin request denied")
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}
