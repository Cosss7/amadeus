package executor

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
	"github.com/Cosss7/amadeus/services/amadeusd/internal/workspace"
)

type record struct {
	Kind              string              `json:"kind,omitempty"`
	Stage             string              `json:"stage,omitempty"`
	CancelRequested   bool                `json:"cancelRequested"`
	CommandID         string              `json:"commandId"`
	Execution         p.Execution         `json:"execution"`
	Dispatch          *p.Dispatch         `json:"dispatch,omitempty"`
	Cancel            *p.Cancel           `json:"cancel,omitempty"`
	Receipt           p.Receipt           `json:"receipt"`
	Handle            *p.SessionHandle    `json:"handle,omitempty"`
	LastSeq           uint64              `json:"lastSeq"`
	Started           bool                `json:"started"`
	Result            *p.Result           `json:"result,omitempty"`
	ObservedResult    *p.Result           `json:"observedResult,omitempty"`
	Cleanup           *p.StopEvidence     `json:"cleanup,omitempty"`
	Workspace         *workspace.Resource `json:"workspace,omitempty"`
	Issues            []p.ExecutionIssue  `json:"issues,omitempty"`
	SubmissionFailure *p.Failure          `json:"submissionFailure,omitempty"`
}
type journal struct {
	mu sync.Mutex
	db *sql.DB
}

func InitSchema(tx *sql.Tx) error {
	_, err := tx.Exec(`
create table if not exists command (id text primary key,body text not null);
create table if not exists outbox (
 id text primary key,frame blob,result_command_id text unique references command(id),
 check ((frame is null) <> (result_command_id is null)));
create table if not exists executor_workspace (id text primary key,body text not null);
create table if not exists workspace_command (id text primary key,body text not null);
create table if not exists project_directory_command (id text primary key,body text not null,completed integer not null);
create table if not exists executor_project_directory (path text primary key,project_id text not null,git integer not null,default_directory integer not null,cloned_from text not null);
create index if not exists executor_project_directory_project on executor_project_directory(project_id);
create table if not exists agent_post (id text primary key,frame_id text not null unique,body text not null);
-- Earlier reconciliation frames copied already durable command and result facts.
delete from outbox where case when json_valid(cast(frame as text))
 then json_extract(cast(frame as text),'$.type')='reconcile.response' else 0 end;
`)
	if err != nil {
		return err
	}
	return migrateCommandRecords(tx)
}

func (r record) validateCommand(id string) error {
	if r.CommandID == id {
		switch r.Kind {
		case "dispatch":
			if r.Dispatch != nil && r.Cancel == nil && r.Dispatch.CommandID == id && r.Dispatch.Execution == r.Execution {
				return nil
			}
		case "cancel":
			if r.Cancel != nil && r.Dispatch == nil && r.Cancel.CommandID == id && r.Cancel.Execution == r.Execution {
				return nil
			}
		}
	}
	return fmt.Errorf("stored command %q does not match its execution record", id)
}

func (j *journal) getWorkspace(key string) (workspace.Resource, bool, error) {
	var resource workspace.Resource
	var body []byte
	err := j.db.QueryRow("select body from executor_workspace where id=?", key).Scan(&body)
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
	_, err = j.db.Exec("insert into executor_workspace(id,body) values(?,?) on conflict(id) do update set body=excluded.body", resource.Key, body)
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
	if err := json.Unmarshal(body, &r); err != nil {
		return record{}, false, err
	}
	return r, true, r.validateCommand(commandID)
}
func (j *journal) all() ([]record, error) {
	rows, err := j.db.Query("select id,body from command order by rowid")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := []record{}
	for rows.Next() {
		var id string
		var body []byte
		var r record
		if err := rows.Scan(&id, &body); err != nil {
			return nil, err
		}
		if err := json.Unmarshal(body, &r); err != nil {
			return nil, err
		}
		if err := r.validateCommand(id); err != nil {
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
		if err := record.validateCommand(record.CommandID); err != nil {
			return err
		}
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
func (j *journal) recover() error {
	records, err := j.all()
	if err != nil {
		return err
	}
	for _, r := range records {
		if releaseProof(r, nil) != nil && r.ObservedResult == nil {
			continue
		}
		if r.Kind == "cancel" && r.Receipt.Admission == p.Accepted {
			continue
		}
		if r.Result != nil {
			continue
		}
		if r.ObservedResult != nil {
			result := *r.ObservedResult
			if r.Workspace != nil && r.Workspace.Ready {
				resource := r.Workspace
				result.Delivery = &p.Delivery{WorkspaceID: resource.ID, Repository: resource.Repository, Cwd: resource.Cwd, BaseRevision: resource.BaseRevision, NonGit: resource.NonGit, Artifacts: []p.DeliveryArtifact{}, Diagnostic: "交付快照采集期间执行服务重启；原始执行终态已保存，交付内容未确认"}
				if r.Dispatch != nil {
					result.Delivery.Repository = r.Dispatch.Config.Cwd
				}
			}
			r.Result = &result
			r.ObservedResult = nil
			r.Stage = "delivery_interrupted"
			if result.Seq > r.LastSeq {
				r.LastSeq = result.Seq
			}
			if proof := releaseProof(r, nil); proof != nil {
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
		if err := j.recoverCommand(r); err != nil {
			return fmt.Errorf("recover command: %w", err)
		}
	}
	return nil
}

func (j *journal) recoverCommand(rec record) error {
	if rec.Kind == "cancel" {
		if rec.Receipt.Admission == p.Admitted {
			rec.Receipt.Admission, rec.Receipt.Phase = p.Unknown, p.PhaseStop
			rec.Receipt.Failure = &p.Failure{Code: "stop_unproven", Message: "service restarted before confirming the stop", UserMessage: "服务已重启，停止结果待确认"}
			return j.put(rec, rec.Receipt)
		}
		return nil
	}
	if rec.Receipt.Admission == p.Admitted && rec.Started {
		rec.Receipt.Admission = p.Accepted
		if err := j.put(rec, rec.Receipt); err != nil {
			return err
		}
	} else if rec.Receipt.Admission == p.Admitted {
		rec.Receipt.Phase = p.PhaseSubmit
		if rec.Stage == "admitted" || rec.Stage == "opening" {
			rec.Receipt.Admission, rec.Receipt.Phase = p.Rejected, p.PhasePrepare
			rec.Receipt.Failure = &p.Failure{Code: "preparation_interrupted", Message: "service restarted before input submission", UserMessage: "准备执行时服务重启，本轮输入未提交"}
			if rec.Stage == "admitted" {
				rec.Receipt.SessionNotCreated, rec.Receipt.Stop = rec.requestedFirstSession(), noProcess()
				rec.Receipt.Retryable = !rec.CancelRequested
			}
		} else {
			rec.Receipt.Admission = p.Unknown
			rec.Receipt.Failure = &p.Failure{Code: "submission_unconfirmed", Message: "service restarted before recording input acceptance", UserMessage: "服务已重启，本轮输入是否被接收需要核实"}
		}
		if err := j.put(rec, rec.Receipt); err != nil {
			return err
		}
	}
	if releaseProof(rec, nil) != nil {
		return nil
	}
	if rec.Receipt.Admission == p.Rejected {
		return j.saveIssue(rec, executionIssue(rec, p.PhaseCleanup, "cleanup_unconfirmed_after_restart", "service restarted without proof of resource release", "服务已重启，执行资源尚未确认释放", nil))
	}
	return j.saveIssue(rec, executionIssue(rec, p.PhaseObserve, "executor_restarted", "service restarted before an execution result was recorded", "服务已重启，执行状态需要核实", nil))
}
