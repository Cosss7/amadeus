package runtime

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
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
	mu    sync.Mutex
	db    *sql.DB
	owned *localdb.Database
}

func openJournal(filename string) (*journal, error) {
	owned, err := localdb.Open(filename, InitSchema)
	if err != nil {
		return nil, err
	}
	return &journal{db: owned.DB, owned: owned}, nil
}

func InitSchema(tx *sql.Tx) error {
	_, err := tx.Exec(`
create table if not exists command (id text primary key,body text not null);
create table if not exists outbox (
 id text primary key,frame blob,result_command_id text unique references command(id),
 check ((frame is null) <> (result_command_id is null)));
create table if not exists runtime_workspace (id text primary key,body text not null);
create table if not exists workspace_command (id text primary key,body text not null);
create table if not exists project_directory_command (id text primary key,body text not null,completed integer not null);
create table if not exists runtime_project_directory (path text primary key,project_id text not null,git integer not null,default_directory integer not null,cloned_from text not null);
create index if not exists runtime_project_directory_project on runtime_project_directory(project_id);
create table if not exists agent_post (id text primary key,frame_id text not null unique,body text not null);
`)
	return err
}

func (j *journal) getWorkspace(key string) (workspace.Resource, bool, error) {
	var resource workspace.Resource
	var body []byte
	err := j.db.QueryRow("select body from runtime_workspace where id=?", key).Scan(&body)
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
	_, err = j.db.Exec("insert into runtime_workspace(id,body) values(?,?) on conflict(id) do update set body=excluded.body", resource.Key, body)
	return err
}
func (j *journal) close() error {
	if j.owned != nil {
		return j.owned.Close()
	}
	return nil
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

type delivery struct {
	id              string
	body            []byte
	resultCommandID sql.NullString
}

func prepareDelivery(message p.Message) (delivery, error) {
	entry := delivery{id: newID()}
	if result, ok := message.(p.Result); ok {
		message = &result
	}
	if result, ok := message.(*p.Result); ok {
		if _, err := p.NewFrame(entry.id, result); err != nil {
			return delivery{}, err
		}
		entry.resultCommandID = sql.NullString{String: result.CommandID, Valid: true}
		return entry, nil
	}
	body, err := p.Encode(entry.id, message)
	entry.body = body
	return entry, err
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
	entries := make([]delivery, 0, len(messages))
	for _, message := range messages {
		entry, err := prepareDelivery(message)
		if err != nil {
			return err
		}
		entries = append(entries, entry)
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
	for _, entry := range entries {
		var err error
		if entry.resultCommandID.Valid {
			_, err = tx.Exec("insert into outbox(id,result_command_id) values(?,?)", entry.id, entry.resultCommandID.String)
		} else {
			_, err = tx.Exec("insert into outbox(id,frame) values(?,?)", entry.id, entry.body)
		}
		if err != nil {
			return err
		}
	}
	return tx.Commit()
}
func (j *journal) enqueue(message p.Message) error {
	return j.putRecords(nil, message)
}

func (j *journal) pending() ([]p.Frame, error) {
	rows, err := j.db.Query("select id,frame,result_command_id from outbox order by rowid limit 256")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var entries []delivery
	for rows.Next() {
		var entry delivery
		if err := rows.Scan(&entry.id, &entry.body, &entry.resultCommandID); err != nil {
			return nil, err
		}
		entries = append(entries, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	frames := make([]p.Frame, 0, len(entries))
	for _, entry := range entries {
		var frame p.Frame
		var err error
		if entry.resultCommandID.Valid {
			frame, err = p.NewFrame(entry.id, &p.LocalResultReady{CommandID: entry.resultCommandID.String})
		} else {
			frame, err = p.Decode(entry.body)
		}
		if err != nil {
			return nil, err
		}
		frames = append(frames, frame)
	}
	return frames, nil
}

func (j *journal) hasPending() (bool, error) {
	var pending bool
	err := j.db.QueryRow("select exists(select 1 from outbox)").Scan(&pending)
	return pending, err
}
func (j *journal) ack(messageID string) error {
	_, err := j.db.Exec("delete from outbox where id=? and result_command_id is null and not exists(select 1 from agent_post where frame_id=?)", messageID, messageID)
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
			r.ObservedResult = nil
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
				result.Stop = strongerStop(result.Stop, proof)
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
