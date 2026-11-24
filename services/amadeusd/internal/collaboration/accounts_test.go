package collaboration

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
)

func TestAccountSessionsSurviveRestartAndExpire(t *testing.T) {
	ctx := context.Background()
	filename := filepath.Join(t.TempDir(), "control.db")
	sessionTime := time.Now()
	clock := sessionTime
	open := func() (*project.Service, *accountSessions, *http.ServeMux) {
		t.Helper()
		service, err := project.Open(filename)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { service.Close() })
		accounts := newAccountSessions(service)
		accounts.now = func() time.Time { return clock }
		mux := http.NewServeMux()
		mux.HandleFunc("POST /api/session", accounts.login)
		mux.HandleFunc("GET /api/session", accounts.current)
		mux.HandleFunc("DELETE /api/session", accounts.logout)
		mux.HandleFunc("POST /api/operation", accounts.requireUser(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		}))
		return service, accounts, mux
	}
	service, accounts, handler := open()
	alice, err := service.CreateAccount(ctx, "alice", "Alice")
	if err != nil {
		t.Fatal(err)
	}
	bob, err := service.CreateAccount(ctx, "bob", "Bob")
	if err != nil {
		t.Fatal(err)
	}
	const local = "http://control.test:7801"
	request := func(method, path, body string, cookie *http.Cookie, origin string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, local+path, strings.NewReader(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, req)
		return result
	}
	login := func(account project.CreatedAccount) *http.Cookie {
		t.Helper()
		body, err := json.Marshal(map[string]string{"login": strings.ToUpper(account.Login), "password": account.Password})
		if err != nil {
			t.Fatal(err)
		}
		result := request(http.MethodPost, "/api/session", string(body), nil, local)
		if result.Code != http.StatusOK {
			t.Fatalf("login returned %d", result.Code)
		}
		var user project.User
		if err := json.Unmarshal(result.Body.Bytes(), &user); err != nil || user != account.User || strings.Contains(result.Body.String(), account.Password) {
			t.Fatal("login returned something other than the account identity")
		}
		cookies := result.Result().Cookies()
		if len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteLaxMode || cookies[0].Path != "/api" || cookies[0].Name != "amadeus_session_7801" {
			t.Fatal("login returned unexpected cookie attributes")
		}
		return cookies[0]
	}
	current := func(cookie *http.Cookie, status int, want project.User) {
		t.Helper()
		result := request(http.MethodGet, "/api/session", "", cookie, "")
		if result.Code != status || len(result.Result().Cookies()) != 0 {
			t.Fatalf("read session returned %d (expected %d), or unexpectedly wrote a cookie", result.Code, status)
		}
		if status == http.StatusOK {
			var user project.User
			if err := json.Unmarshal(result.Body.Bytes(), &user); err != nil || user != want {
				t.Fatalf("read current identity: %v, %v", user, err)
			}
		}
	}
	current(nil, http.StatusUnauthorized, project.User{})
	wrongPassword := request(http.MethodPost, "/api/session", `{"login":"alice","password":"invalid"}`, nil, local)
	missingAccount := request(http.MethodPost, "/api/session", `{"login":"missing","password":"invalid"}`, nil, local)
	if wrongPassword.Code != http.StatusUnauthorized || missingAccount.Code != wrongPassword.Code ||
		missingAccount.Body.String() != wrongPassword.Body.String() || len(wrongPassword.Result().Cookies()) != 0 || len(missingAccount.Result().Cookies()) != 0 {
		t.Fatal("invalid credentials should return the same error without a session cookie")
	}
	foreignPage := "http://other.test:7801"
	crossOrigin := request(http.MethodPost, "/api/session", "", nil, foreignPage)
	if crossOrigin.Code != http.StatusForbidden {
		t.Fatalf("cross-origin login returned %d", crossOrigin.Code)
	}
	aliceCookie := login(alice)
	bobCookie := login(bob)
	stored, err := accounts.projects.AccountSessionStore().All()
	if err != nil || len(stored) != 2 {
		t.Fatalf("expected two independent persisted sessions: %v", err)
	}
	for _, cookie := range []*http.Cookie{aliceCookie, bobCookie} {
		digest := sha256.Sum256([]byte(cookie.Value))
		if stored[base64.RawURLEncoding.EncodeToString(digest[:])] == nil || stored[cookie.Value] != nil {
			t.Fatal("session was not persisted by its hashed token")
		}
	}
	for _, attempt := range []struct {
		cookie *http.Cookie
		origin string
		status int
	}{
		{nil, local, http.StatusUnauthorized},
		{aliceCookie, foreignPage, http.StatusForbidden},
		{aliceCookie, local, http.StatusNoContent},
	} {
		result := request(http.MethodPost, "/api/operation", "", attempt.cookie, attempt.origin)
		if result.Code != attempt.status {
			t.Fatalf("protected operation returned %d, expected %d", result.Code, attempt.status)
		}
	}
	crossOrigin = request(http.MethodDelete, "/api/session", "", aliceCookie, foreignPage)
	if crossOrigin.Code != http.StatusForbidden {
		t.Fatalf("cross-origin logout returned %d", crossOrigin.Code)
	}
	current(aliceCookie, http.StatusOK, alice.User)
	logout := request(http.MethodDelete, "/api/session", "", aliceCookie, local)
	expiredCookie := logout.Result().Cookies()
	if logout.Code != http.StatusOK || len(expiredCookie) != 1 || expiredCookie[0].Name != aliceCookie.Name || expiredCookie[0].MaxAge >= 0 {
		t.Fatal("logout did not clear the current cookie")
	}
	current(aliceCookie, http.StatusUnauthorized, project.User{})
	current(bobCookie, http.StatusOK, bob.User)
	if err := service.Close(); err != nil {
		t.Fatal(err)
	}
	_, _, handler = open()
	current(aliceCookie, http.StatusUnauthorized, project.User{})
	current(bobCookie, http.StatusOK, bob.User)
	clock = sessionTime.Add(7*24*time.Hour - time.Second)
	current(bobCookie, http.StatusOK, bob.User)
	clock = clock.Add(time.Second)
	current(bobCookie, http.StatusUnauthorized, project.User{})
	current(login(bob), http.StatusOK, bob.User)
}

func TestAccountSessionCookiesSeparatePorts(t *testing.T) {
	first := httptest.NewRequest(http.MethodGet, "http://localhost:7801/api/session", nil)
	second := httptest.NewRequest(http.MethodGet, "http://localhost:7802/api/session", nil)
	standard := httptest.NewRequest(http.MethodGet, "http://localhost/api/session", nil)
	if accountCookieName(first) == accountCookieName(second) || accountCookieName(standard) == accountCookieName(first) {
		t.Fatal("session cookies should not overwrite an instance on another port")
	}
}
