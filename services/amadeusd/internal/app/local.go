package app

import (
	"context"
	"database/sql"
	"io/fs"
	"net"
	"net/http"
	"strings"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
)

const LocalNodeID = "local-node"

func OpenLocal(ctx context.Context, database string) (*API, error) {
	projects, err := project.Open(database)
	if err != nil {
		return nil, err
	}
	return newLocal(ctx, projects)
}

func NewLocal(ctx context.Context, db *sql.DB) (*API, error) {
	return newLocal(ctx, project.New(db))
}

func newLocal(ctx context.Context, projects *project.Service) (*API, error) {
	user, err := projects.LocalIdentity(ctx, LocalNodeID)
	if err != nil {
		projects.Close()
		return nil, err
	}
	a := newAPI(projects, NewHub())
	a.local = user
	return a, nil
}

func (a *API) Close() error { return a.projects.Close() }

func (a *API) Handler(static fs.FS) http.Handler {
	handler := http.NewCrossOriginProtection().Handler(a.handler(static))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = strings.Trim(r.Host, "[]")
		}
		if !strings.EqualFold(host, "localhost") && !net.ParseIP(host).IsLoopback() {
			writeError(w, http.StatusForbidden, "invalid_host", "请使用本机地址打开 Amadeus")
			return
		}
		handler.ServeHTTP(w, r)
	})
}
