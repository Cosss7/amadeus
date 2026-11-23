package runtime

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/filelock"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"

	p "github.com/Cosss7/amadeus/packages/protocol"
	_ "modernc.org/sqlite"
)

type record struct {
	Kind            string              `json:"kind,omitempty"`
	Stage           string              `json:"stage,omitempty"`
	CancelRequested bool                `json:"cancelRequested"`
	CommandID       string              `json:"commandId"`
	Execution       p.Execution         `json:"execution"`
	Fingerprint     string              `json:"fingerprint"`
	Receipt         p.Receipt           `json:"receipt"`
	Handle          *p.SessionHandle    `json:"handle,omitempty"`
	LastSeq         uint64              `json:"lastSeq"`
	Started         bool                `json:"started"`
	Result          *p.Result           `json:"result,omitempty"`
	ObservedResult  *p.Result           `json:"observedResult,omitempty"`
	Cleanup         *p.StopEvidence     `json:"cleanup,omitempty"`
	Workspace       *workspace.Resource `json:"workspace,omitempty"`
}
type journal struct {
	mu   sync.Mutex
	db   *sql.DB
	lock *filelock.Lock
}

func openJournal(filename string) (*journal, error) {
	var ownership *filelock.Lock
	dsn := filename + "?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"
	if filename != ":memory:" {
		absolute, err := filepath.Abs(filename)
		if err != nil {
			return nil, err
		}
		if err := os.MkdirAll(filepath.Dir(absolute), 0700); err != nil {
			return nil, err
		}
		ownership, err = filelock.Acquire(absolute + ".lock")
		if err != nil {
			return nil, fmt.Errorf("execution journal is already owned or unavailable: %w", err)
		}
		u := url.URL{Scheme: "file", Path: filepath.ToSlash(absolute), RawQuery: "_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"}
		if len(u.Path) > 1 && u.Path[1] == ':' {
			u.Path = "/" + u.Path
		}
		dsn = u.String()
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		if ownership != nil {
			ownership.Close()
		}
		return nil, err
	}
	db.SetMaxOpenConns(1)
	success := false
	defer func() {
		if !success && ownership != nil {
			ownership.Close()
		}
	}()
	var application, version, tables int
	if err := db.QueryRow("pragma application_id").Scan(&application); err != nil {
		db.Close()
		return nil, err
	}
	if err := db.QueryRow("pragma user_version").Scan(&version); err != nil {
		db.Close()
		return nil, err
	}
	if err := db.QueryRow("select count(*) from sqlite_master where type='table' and name not like 'sqlite_%'").Scan(&tables); err != nil {
		db.Close()
		return nil, err
	}
	if !((application == 0 && version == 0 && tables == 0) || (application == 0x414d414a && version == 6)) {
		db.Close()
		return nil, fmt.Errorf("database does not belong to amadeusd")
	}
	if _, err := db.Exec("pragma journal_mode=WAL"); err != nil {
		db.Close()
		return nil, err
	}
	tx, err := db.Begin()
	if err != nil {
		db.Close()
		return nil, err
	}
	if _, err := tx.Exec(`
create table if not exists command (id text primary key,body text not null);
create table if not exists outbox (id text primary key,frame blob not null);
create table if not exists workspace (id text primary key,body text not null);
create table if not exists workspace_command (id text primary key,body text not null);
create table if not exists project_directory_command (id text primary key,body text not null,completed integer not null);
create table if not exists project_directory (path text primary key,project_id text not null,git integer not null,default_directory integer not null,cloned_from text not null);
create index if not exists project_directory_project on project_directory(project_id);
create table if not exists agent_post (id text primary key,frame_id text not null unique,body text not null);
pragma application_id=1095582026;
pragma user_version=6;`); err != nil {
		tx.Rollback()
		db.Close()
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		db.Close()
		return nil, err
	}
	success = true
	return &journal{db: db, lock: ownership}, nil
}

func (j *journal) getWorkspace(key string) (workspace.Resource, bool, error) {
	var resource workspace.Resource
	var body []byte
	err := j.db.QueryRow("select body from workspace where id=?", key).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return resource, false, nil
	}
	if err != nil {
		return resource, false, err
	}
	err = json.Unmarshal(body, &resource)
	return resource, true, err
}

func (j *journal) putWorkspace(resource workspace.Resource) error {
	body, err := json.Marshal(resource)
	if err != nil {
		return err
	}
	_, err = j.db.Exec("insert into workspace(id,body) values(?,?) on conflict(id) do update set body=excluded.body", resource.Key, body)
	return err
}
func (j *journal) close() error {
	err := j.db.Close()
	if j.lock != nil {
		return errors.Join(err, j.lock.Close())
	}
	return err
}
func (j *journal) get(commandID string) (record, bool, error) {
	var r record
	var body []byte
	err := j.db.QueryRow("select body from command where id=?", commandID).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return r, false, nil
	}
	if err != nil {
		return r, false, err
	}
	err = json.Unmarshal(body, &r)
	return r, true, err
}
func (j *journal) all() ([]record, error) {
	rows, err := j.db.Query("select body from command order by rowid")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []record{}
	for rows.Next() {
		var body []byte
		var r record
		if err := rows.Scan(&body); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(body, &r); err != nil {
			return nil, err
		}
		result = append(result, r)
	}
	return result, rows.Err()
}
func (j *journal) put(r record, messages ...p.Message) error {
	return j.putRecords([]record{r}, messages...)
}

func (j *journal) putRecords(records []record, messages ...p.Message) error {
	bodies := make([][]byte, len(records))
	for i, record := range records {
		body, err := json.Marshal(record)
		if err != nil {
			return err
		}
		bodies[i] = body
	}
	frames := make([][]byte, 0, len(messages))
	for _, message := range messages {
		frame, err := p.Encode(newID(), message)
		if err != nil {
			return err
		}
		frames = append(frames, frame)
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	tx, err := j.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for i, record := range records {
		if _, err := tx.Exec("insert into command(id,body) values(?,?) on conflict(id) do update set body=excluded.body", record.CommandID, bodies[i]); err != nil {
			return err
		}
	}
	for _, frame := range frames {
		if err := insertFrame(tx, frame); err != nil {
			return err
		}
	}
	return tx.Commit()
}
func insertFrame(tx *sql.Tx, frame []byte) error {
	f, err := p.Decode(frame)
	if err != nil {
		return err
	}
	_, err = tx.Exec("insert into outbox(id,frame) values(?,?)", f.ID, frame)
	return err
}
func (j *journal) enqueue(message p.Message) error {
	frame, err := p.Encode(newID(), message)
	if err != nil {
		return err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	tx, err := j.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := insertFrame(tx, frame); err != nil {
		return err
	}
	return tx.Commit()
}
func (j *journal) pending() ([][]byte, error) {
	rows, err := j.db.Query("select frame from outbox order by rowid limit 256")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := [][]byte{}
	for rows.Next() {
		var frame []byte
		if err := rows.Scan(&frame); err != nil {
			return nil, err
		}
		result = append(result, frame)
	}
	return result, rows.Err()
}
func (j *journal) ack(messageID string) error {
	_, err := j.db.Exec("delete from outbox where id=? and not exists(select 1 from agent_post where frame_id=?)", messageID, messageID)
	return err
}
func (j *journal) recover() error {
	records, err := j.all()
	if err != nil {
		return err
	}
	for _, r := range records {
		if r.CancelRequested && r.Cleanup != nil && r.Cleanup.ConfirmsStop() && r.ObservedResult == nil {
			continue
		}
		if r.Kind == "cancel" && r.Receipt.Admission == p.Accepted {
			continue
		}
		if r.Result != nil || r.Receipt.Admission == p.Rejected {
			continue
		}
		if r.ObservedResult != nil {
			result := *r.ObservedResult
			if r.Workspace != nil && r.Workspace.Ready {
				resource := r.Workspace
				result.Delivery = &p.Delivery{WorkspaceID: resource.ID, Repository: resource.Repository, Cwd: resource.Cwd, BaseRevision: resource.BaseRevision, NonGit: resource.NonGit, Artifacts: []p.DeliveryArtifact{}, Diagnostic: "交付快照采集期间执行服务重启；原始执行终态已保存，交付内容未确认"}
				if frame, err := p.Decode([]byte(r.Fingerprint)); err == nil {
					if dispatch, ok := frame.Message.(*p.Dispatch); ok {
						result.Delivery.Repository = dispatch.Config.Cwd
					}
				}
			}
			r.Result = &result
			r.Stage = "delivery_interrupted"
			if result.Seq > r.LastSeq {
				r.LastSeq = result.Seq
			}
			proof := r.Cleanup
			if proof == nil {
				proof = result.Stop
			}
			if proof != nil && proof.ConfirmsStop() {
				r.Cleanup = proof
				result.Stop = proof
				if err := j.put(r, r.Result); err != nil {
					return err
				}
			} else {
				r.Cleanup = &p.StopEvidence{Mode: p.InterruptProcess, ActivityStopped: true, Root: p.ExitUnproven, Workload: p.ExitUnproven, Detail: "执行服务在交付采集期间重启，进程清理尚未确认"}
				r.LastSeq++
				event := p.Event{Execution: r.Execution, InstanceID: result.InstanceID, CommandID: r.CommandID, Seq: r.LastSeq, OccurredAt: time.Now().UTC(), Kind: p.StopReported, Stop: r.Cleanup}
				if err := j.put(r, r.Result, event); err != nil {
					return err
				}
			}
			continue
		}
		r.Receipt.Admission = p.Unknown
		r.Receipt.Failure = &p.Failure{Code: "runtime_restarted", Message: "prior execution acceptance or stop requires reconciliation; not replayed"}
		if err := j.put(r, r.Receipt); err != nil {
			return fmt.Errorf("recover command: %w", err)
		}
	}
	return nil
}
