package project

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/alexedwards/scs/sqlite3store"
	_ "modernc.org/sqlite"
)

// Keep the initial version until a release decision. Recreate development databases after schema changes.
const schemaVersion = 1
const applicationID = 0x414d4144
const accountSessionsTable = "account_session"
const schema = `
create table if not exists user_account (
 id text primary key not null, login text not null unique, display_name text not null,
 password_salt blob not null check(length(password_salt) = 16),
 password_hash blob not null check(length(password_hash) = 32),
 password_memory integer not null check(password_memory between 1 and 65536),
 password_iterations integer not null check(password_iterations between 1 and 8),
 password_parallelism integer not null check(password_parallelism between 1 and 8));
create table if not exists ` + accountSessionsTable + ` (
 token text primary key not null, data blob not null, expiry real not null);
create index if not exists account_session_expiry on ` + accountSessionsTable + `(expiry);
create table if not exists project (
 id text primary key, name text not null, creator_id text not null references user_account(id), body text not null);
create table if not exists project_directory_attempt (
 command_id text primary key, project_id text not null references project(id), node_id text not null references node_identity(id),
 state text not null, request text not null, body text not null, result text, result_message_id text unique);
create index if not exists project_directory_attempt_node on project_directory_attempt(node_id,state);
create table if not exists project_directory (
 project_id text not null references project(id), node_id text not null references node_identity(id),
 command_id text not null references project_directory_attempt(command_id), primary key(project_id,node_id));
create table if not exists project_member (
 project_id text not null references project(id), user_id text not null references user_account(id),
 primary key(project_id,user_id));
create index if not exists project_member_user on project_member(user_id,project_id);
create table if not exists registered_agent (
 id text primary key, owner_id text not null, node_id text not null references node_identity(id), name text not null, body text not null,
 unique(owner_id,name));
create table if not exists node_identity (
 id text primary key,name text not null,owner_id text not null references user_account(id),
 token_hash blob not null,registration text);
create index if not exists node_owner on node_identity(owner_id);
create table if not exists thread (
 id text primary key, project_id text not null references project(id),
 owner_id text not null,client_id text not null,body text not null,
 unique(owner_id,client_id));
create table if not exists post (
 publication_order integer primary key autoincrement,
 id text not null unique,thread_id text not null references thread(id),
 sequence integer not null,author_kind text not null,author_id text not null,client_id text,body text not null,
 unique(thread_id,sequence),unique(thread_id,author_kind,author_id,client_id));
create table if not exists session (
 id text primary key,thread_id text not null references thread(id),
 registered_agent_id text not null references registered_agent(id),body text not null);
create table if not exists participant (
 id text primary key,thread_id text not null references thread(id),
 registered_agent_id text not null references registered_agent(id),
 name text not null,session_id text not null unique references session(id),body text not null,
 unique(thread_id,name));
create table if not exists work (
 id text primary key,thread_id text not null references thread(id),
 post_id text not null unique references post(id),participant_id text not null references participant(id),
 session_id text not null references session(id),node_id text not null references node_identity(id),
 sequence integer not null,state text not null,stop_id text not null default '',body text not null,
 unique(thread_id,sequence));
create table if not exists workspace (
 id text primary key,thread_id text not null references thread(id),
 node_id text not null references node_identity(id),location_command_id text not null references project_directory_attempt(command_id),
 command_id text not null unique,state text not null,body text not null,unique(thread_id,node_id));
create table if not exists workspace_attempt (
 command_id text primary key,workspace_id text not null references workspace(id),
 dispatched integer not null default 0,request text not null,
 result text,result_message_id text unique);
create table if not exists execution_run (
 id text primary key,work_id text not null references work(id),thread_id text not null references thread(id),
 node_id text not null,command_id text not null unique,session_id text not null references session(id),
 node_held integer not null,thread_held integer not null,body text not null);
create unique index if not exists execution_thread_owner on execution_run(thread_id) where thread_held=1;
create table if not exists execution_fact (
 fact_key text primary key,node_id text not null,body text not null);
create table if not exists execution_message (
 message_id text primary key,fact_key text not null references execution_fact(fact_key));
create table if not exists agent_post_operation (
 node_id text not null,request_id text not null,run_id text not null references execution_run(id),body text not null,
 primary key(node_id,request_id));
create table if not exists work_stop (
 id text primary key,work_id text not null unique references work(id),run_id text not null references execution_run(id),
 node_id text not null,state text not null,body text not null);
`

type Service struct {
	db           *sql.DB
	sessions     *sqlite3store.SQLite3Store
	stopSessions func()
}

func Open(filename string) (*Service, error) {
	if filename == "" {
		return nil, fmt.Errorf("database path is required")
	}
	dsn := ":memory:?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"
	if filename != ":memory:" {
		absolute, err := filepath.Abs(filename)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(absolute), 0700); err != nil {
			return nil, err
		}
		u := url.URL{Scheme: "file", Path: filepath.ToSlash(absolute), RawQuery: "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"}
		if len(u.Path) > 1 && u.Path[1] == ':' {
			u.Path = "/" + u.Path
		}
		dsn = u.String()
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	fail := func(err error) (*Service, error) { db.Close(); return nil, err }
	var application, version, tables int
	if err := db.QueryRow("pragma application_id").Scan(&application); err != nil {
		return fail(err)
	}
	if err := db.QueryRow("pragma user_version").Scan(&version); err != nil {
		return fail(err)
	}
	if err := db.QueryRow("select count(*) from sqlite_master where type='table' and name not like 'sqlite_%'").Scan(&tables); err != nil {
		return fail(err)
	}
	if !((application == 0 && version == 0 && tables == 0) || (application == applicationID && version == schemaVersion)) {
		return fail(fmt.Errorf("database is not a current Amadeus configuration store; create a new database"))
	}
	if _, err := db.Exec("pragma journal_mode=WAL"); err != nil {
		return fail(err)
	}
	tx, err := db.Begin()
	if err != nil {
		return fail(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(schema); err != nil {
		return fail(err)
	}
	if _, err := tx.Exec(fmt.Sprintf("pragma application_id=%d; pragma user_version=%d;", applicationID, schemaVersion)); err != nil {
		return fail(err)
	}
	if err := tx.Commit(); err != nil {
		return fail(err)
	}
	sessions := sqlite3store.NewWithConfig(db, sqlite3store.Config{
		TableName:       accountSessionsTable,
		CleanUpInterval: 5 * time.Minute,
	})
	return &Service{db: db, sessions: sessions, stopSessions: sync.OnceFunc(sessions.StopCleanup)}, nil
}

func (s *Service) Close() error {
	s.stopSessions()
	return s.db.Close()
}

func (s *Service) AccountSessionStore() *sqlite3store.SQLite3Store { return s.sessions }

func id(prefix string) string { return prefix + "-" + rand.Text() }
func now() string             { return time.Now().UTC().Format(time.RFC3339Nano) }

type queryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func one[T any](ctx context.Context, q queryer, query string, args ...any) (T, error) {
	var value T
	var body []byte
	if err := q.QueryRowContext(ctx, query, args...).Scan(&body); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			err = problem("not_found", "记录不存在")
		}
		return value, err
	}
	err := json.Unmarshal(body, &value)
	return value, err
}

func many[T any](ctx context.Context, q queryer, query string, args ...any) ([]T, error) {
	values := []T{}
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var value T
		var body []byte
		if err := rows.Scan(&body); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(body, &value); err != nil {
			return nil, err
		}
		values = append(values, value)
	}
	return values, rows.Err()
}

func save(ctx context.Context, tx *sql.Tx, query string, value any, args ...any) error {
	body, err := json.Marshal(value)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, query, append(args, string(body))...)
	return err
}

func (s *Service) change(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}
