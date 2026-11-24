package collaboration

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
	"github.com/alexedwards/scs/v2"
)

const accountSessionLifetime = 7 * 24 * time.Hour
const accountSessionUserKey = "user_id"
const accountSessionCookie = "amadeus_session"

type accountSessions struct {
	projects *project.Service
	manager  *scs.SessionManager
	now      func() time.Time
}

func newAccountSessions(projects *project.Service) *accountSessions {
	manager := scs.New()
	manager.Lifetime = accountSessionLifetime
	manager.Store = projects.AccountSessionStore()
	manager.HashTokenInStore = true
	manager.Cookie.Path = "/api"
	return &accountSessions{projects: projects, manager: manager, now: time.Now}
}

func (a *accountSessions) login(w http.ResponseWriter, r *http.Request) {
	if !allowAccountRequestOrigin(w, r) {
		return
	}
	var input struct {
		Login    string `json:"login"`
		Password string `json:"password"`
	}
	if !decodeBody(w, r, &input, "login", "password") {
		return
	}
	user, err := a.projects.AuthenticateAccount(r.Context(), input.Login, input.Password)
	if errors.Is(err, project.ErrInvalidCredentials) {
		writeError(w, http.StatusUnauthorized, "invalid_credentials", "登录名或密码错误")
		return
	}
	if err != nil {
		accountSessionError(w, err)
		return
	}
	session, err := a.loadSession(w, r)
	if err == nil {
		err = a.manager.RenewToken(session)
	}
	if err != nil {
		accountSessionError(w, err)
		return
	}
	a.manager.Put(session, accountSessionUserKey, user.ID)
	a.manager.SetDeadline(session, a.now().Add(accountSessionLifetime))
	token, expiry, err := a.manager.Commit(session)
	if err != nil {
		accountSessionError(w, err)
		return
	}
	a.writeCookie(w, r, session, token, expiry)
	writeJSON(w, user)
}

func (a *accountSessions) current(w http.ResponseWriter, r *http.Request) {
	_, user, ok := a.loadUser(w, r)
	if ok {
		writeJSON(w, user)
	}
}

func (a *accountSessions) logout(w http.ResponseWriter, r *http.Request) {
	session, _, ok := a.loadUser(w, r)
	if !ok || !allowAccountRequestOrigin(w, r) {
		return
	}
	if err := a.manager.Destroy(session); err != nil {
		accountSessionError(w, err)
		return
	}
	a.writeCookie(w, r, session, "", time.Time{})
	writeJSON(w, map[string]bool{"ok": true})
}

func (a *accountSessions) requireUser(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		_, user, ok := a.loadUser(w, r)
		if !ok || !allowAccountRequestOrigin(w, r) {
			return
		}
		next(w, r.WithContext(project.WithUser(r.Context(), user)))
	}
}

func (a *accountSessions) loadUser(w http.ResponseWriter, r *http.Request) (context.Context, project.User, bool) {
	session, err := a.loadSession(w, r)
	if err != nil {
		accountSessionError(w, err)
		return nil, project.User{}, false
	}
	userID := a.manager.GetString(session, accountSessionUserKey)
	if userID == "" || !a.manager.Deadline(session).After(a.now()) {
		writeError(w, http.StatusUnauthorized, "login_required", "请先登录")
		return nil, project.User{}, false
	}
	user, err := a.projects.UserByID(r.Context(), userID)
	if errors.Is(err, sql.ErrNoRows) {
		writeError(w, http.StatusUnauthorized, "login_required", "请先登录")
		return nil, project.User{}, false
	}
	if err != nil {
		accountSessionError(w, err)
		return nil, project.User{}, false
	}
	return session, user, true
}

func (a *accountSessions) loadSession(w http.ResponseWriter, r *http.Request) (context.Context, error) {
	w.Header().Add("Vary", "Cookie")
	var token string
	if cookie, err := r.Cookie(accountCookieName(r)); err == nil {
		token = cookie.Value
	}
	return a.manager.Load(r.Context(), token)
}

func (a *accountSessions) writeCookie(w http.ResponseWriter, r *http.Request, session context.Context, token string, expiry time.Time) {
	manager := *a.manager
	manager.Cookie.Name = accountCookieName(r)
	manager.Cookie.Secure = r.TLS != nil || strings.HasPrefix(r.Header.Get("Origin"), "https://")
	manager.WriteSessionCookie(session, w, token, expiry)
}

func accountCookieName(r *http.Request) string {
	_, port, err := net.SplitHostPort(r.Host)
	if err == nil {
		if number, err := strconv.ParseUint(port, 10, 16); err == nil {
			return accountSessionCookie + "_" + strconv.FormatUint(number, 10)
		}
	}
	return accountSessionCookie
}

func allowAccountRequestOrigin(w http.ResponseWriter, r *http.Request) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	}
	site := r.Header.Get("Sec-Fetch-Site")
	origin := r.Header.Get("Origin")
	if (site == "" || site == "same-origin" || site == "none") && accountOriginMatches(r, origin) {
		return true
	}
	writeError(w, http.StatusForbidden, "forbidden_origin", "请求来源不受信任")
	return false
}

func accountOriginMatches(r *http.Request, value string) bool {
	if value == "" {
		return true
	}
	origin, err := url.Parse(value)
	return err == nil && (origin.Scheme == "https" || (origin.Scheme == "http" && r.TLS == nil)) &&
		strings.EqualFold(origin.Host, r.Host) && origin.User == nil && origin.Path == "" &&
		origin.RawQuery == "" && origin.Fragment == ""
}

func accountSessionError(w http.ResponseWriter, err error) {
	log.Printf("Account session request failed: %v", err)
	writeError(w, http.StatusInternalServerError, "internal_error", "请求失败")
}
