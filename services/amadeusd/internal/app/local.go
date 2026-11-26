package app

import (
	"context"
	"database/sql"
	"io/fs"
	"net"
	"net/http"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/app/project"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

const LocalNodeID = "local-node"

func NewLocal(ctx context.Context, db *sql.DB, engines *engine.Registry) (*API, error) {
	events := newEventStream()
	projects := project.New(db, engines, events.publish)
	user, err := projects.LocalIdentity(ctx, LocalNodeID)
	if err != nil {
		return nil, err
	}
	return &API{projects: projects, local: user, events: events, engines: engines}, nil
}

func (a *API) CloseEventStreams() { a.events.close() }

func (a *API) HandleThreadTool(ctx context.Context, request p.ThreadToolRequest) (any, error) {
	return a.projects.HandleThreadTool(ctx, request)
}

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
