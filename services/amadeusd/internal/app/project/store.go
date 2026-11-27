package project

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/engine"
)

const schema = `
create table if not exists project (
 id text primary key, name text not null, body text not null);
create table if not exists project_directory_attempt (
 command_id text primary key, project_id text not null references project(id),
 state text not null, request text not null, body text not null, result text, result_message_id text unique);
create table if not exists project_directory (
 project_id text primary key not null references project(id),
 command_id text not null references project_directory_attempt(command_id));
create table if not exists registered_agent (
 id text primary key, name text not null unique, body text not null);
create table if not exists router_agent (
 singleton integer primary key check (singleton=1), body text not null);
create table if not exists thread (
 id text primary key, project_id text not null references project(id),
 client_id text not null unique,creation_input text not null,body text not null);
create table if not exists post (
 publication_order integer primary key autoincrement,
 id text not null unique,thread_id text not null references thread(id),
 sequence integer not null,author_kind text not null,author_id text not null,client_id text,body text not null,
 unique(thread_id,sequence),unique(thread_id,author_kind,author_id,client_id));
create table if not exists post_revision (
 revision_order integer primary key autoincrement,
 post_id text not null references post(id),content text not null,created_at text not null,editor text not null);
create index if not exists post_revision_history on post_revision(post_id,revision_order);
create view if not exists current_post as
 select post.publication_order,post.id,post.thread_id,post.sequence,post.author_kind,post.author_id,post.client_id,
 case when revision.revision_order is null then post.body else
   json_set(post.body,'$.body',revision.content,'$.editedAt',revision.created_at,'$.editedBy',json(revision.editor))
 end as body
 from post left join post_revision revision on revision.revision_order=(
   select revision_order from post_revision where post_id=post.id order by revision_order desc limit 1);
create table if not exists pending_question (
 post_id text primary key not null references post(id),thread_id text not null references thread(id));
create index if not exists pending_question_thread on pending_question(thread_id);
create table if not exists session (
 id text primary key,thread_id text references thread(id),project_id text references project(id),
 registered_agent_id text references registered_agent(id),body text not null,
 check ((thread_id is null) != (project_id is null)),
 check ((thread_id is null) = (registered_agent_id is null)));
create table if not exists router_project_session (
 project_id text primary key references project(id), session_id text not null unique references session(id));
create table if not exists thread_agent (
 id text primary key,thread_id text not null references thread(id),
 registered_agent_id text not null references registered_agent(id),
 name text not null,session_id text not null unique references session(id),body text not null,
 unique(thread_id,name));
create table if not exists work (
 id text primary key,thread_id text not null references thread(id),
 post_id text unique references post(id),thread_agent_id text references thread_agent(id),
 session_id text not null references session(id),
 sequence integer not null,state text not null,stop_id text not null default '',body text not null);
create unique index if not exists published_work_sequence on work(thread_id,sequence) where post_id is not null;
create table if not exists worker_initial_context (
 work_id text primary key not null references work(id),
 preparation_work_id text unique references work(id),
 deadline integer,
 selection text,
 check (preparation_work_id is not null or selection is not null));
create table if not exists workspace (
 id text primary key,thread_id text not null references thread(id),
 location_command_id text not null references project_directory_attempt(command_id),
 command_id text not null unique,state text not null,body text not null,unique(thread_id));
create table if not exists workspace_attempt (
 command_id text primary key,workspace_id text not null references workspace(id),
 dispatched integer not null default 0,request text not null,
 result text,result_message_id text unique);
create table if not exists execution_run (
 id text primary key,work_id text not null references work(id),thread_id text not null references thread(id),
 command_id text not null unique,session_id text not null references session(id),
 capacity_held integer not null,thread_held integer not null,body text not null);
create unique index if not exists execution_thread_owner on execution_run(thread_id) where thread_held=1;
create unique index if not exists execution_session_owner on execution_run(session_id) where thread_held=1;
create table if not exists execution_fact (
 fact_key text primary key,body_digest blob not null);
create table if not exists execution_message (
 message_id text primary key,fact_key text not null references execution_fact(fact_key));
create table if not exists agent_post_operation (
 request_id text primary key not null,run_id text not null references execution_run(id),body text not null);
create table if not exists thread_tool_operation (
 run_id text not null references execution_run(id),operation_id text not null,body text not null,
 primary key(run_id,operation_id));
create table if not exists work_stop (
 id text primary key,work_id text not null unique references work(id),run_id text not null references execution_run(id),
 state text not null,body text not null);
`

type registrationLookup interface {
	Registration(string) (engine.Registration, bool)
	RouterRegistration(string) (engine.RouterRegistration, bool)
}

type Service struct {
	db            *sql.DB
	engines       registrationLookup
	engineReports []p.EngineRegistration
	viewsChanged  func(ViewChanges)
}

func InitSchema(tx *sql.Tx) error {
	var previousThreadAgentSchema, previousNodeSchema, previousIdentitySchema bool
	if err := tx.QueryRow(`select exists(select 1 from sqlite_master where type='table' and name='participant')
 or exists(select 1 from pragma_table_info('work') where name='participant_id'),
 exists(select 1 from sqlite_master where type='table' and name='node_identity'),
 exists(select 1 from sqlite_master where type='table' and name='local_identity')`).Scan(&previousThreadAgentSchema, &previousNodeSchema, &previousIdentitySchema); err != nil {
		return err
	}
	if previousThreadAgentSchema {
		return errors.New("thread agents use an earlier development schema; use a new database path")
	}
	if previousNodeSchema {
		return errors.New("execution nodes use an earlier development schema; use a new database path")
	}
	if previousIdentitySchema {
		return errors.New("local collaboration uses an earlier development schema; use a new database path")
	}
	if _, err := tx.Exec(schema); err != nil {
		return err
	}
	var hasDigest, hasProjectSession, hasCreationInput bool
	if err := tx.QueryRow(`select exists(select 1 from pragma_table_info('execution_fact') where name='body_digest'),
 exists(select 1 from pragma_table_info('session') where name='project_id'),
 exists(select 1 from pragma_table_info('thread') where name='creation_input')`).Scan(&hasDigest, &hasProjectSession, &hasCreationInput); err != nil {
		return err
	}
	if !hasDigest {
		return errors.New("execution facts use an earlier development schema; use a new database path")
	}
	if !hasProjectSession {
		return errors.New("sessions use an earlier development schema; use a new database path")
	}
	if !hasCreationInput {
		return errors.New("thread creation uses an earlier development schema; use a new database path")
	}
	var postRequired bool
	if err := tx.QueryRow(`select "notnull" from pragma_table_info('work') where name='post_id'`).Scan(&postRequired); err != nil {
		return err
	}
	if postRequired {
		return errors.New("worker context preparation requires a new development database path")
	}
	_, err := tx.Exec(viewChangeSchema)
	return err
}

func New(db *sql.DB, engines registrationLookup, reports []p.EngineRegistration, viewsChanged func(ViewChanges)) *Service {
	return &Service{db: db, engines: engines, engineReports: slices.Clone(reports), viewsChanged: viewsChanged}
}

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
	changes, err := takeViewChanges(ctx, tx)
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if s.viewsChanged != nil && !changes.empty() {
		s.viewsChanged(changes)
	}
	return nil
}
