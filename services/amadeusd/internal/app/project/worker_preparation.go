package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"time"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

const workerPreparationTimeout = 2 * time.Minute

func insertPostWork(ctx context.Context, tx *sql.Tx, post *Post) error {
	work := post.Work
	first := post.Mention.Kind == "registered_agent"
	var preparationID any
	var deadline any
	var selection any = "{}"
	if first && post.Author.ID != "router-"+work.InitiatorID {
		router, err := routerAgent(ctx, tx, work.InitiatorID)
		if err != nil {
			return err
		}
		if router.RegisteredAgentID != "" {
			thread, err := ownedThread(ctx, tx, work.ThreadID, work.InitiatorID)
			if err != nil {
				return err
			}
			session, err := routerSession(ctx, tx, thread.ProjectID, router.RegisteredAgentID)
			if err != nil {
				return err
			}
			preparation := Work{
				ID: id("work"), ThreadID: work.ThreadID, PostID: post.ID, InitiatorID: work.InitiatorID,
				RouterAgentID: router.ID, ThreadAgentName: router.Name, SessionID: session.ID, NodeID: session.NodeID,
				PreparesWorkID: work.ID, Sequence: work.Sequence, State: "queued", CreatedAt: work.CreatedAt,
			}
			if err := insertWork(ctx, tx, preparation, nil); err != nil {
				return err
			}
			preparationID = preparation.ID
			deadline = time.Now().Add(workerPreparationTimeout).UnixMilli()
			selection = nil
		}
	}
	if err := insertWork(ctx, tx, *work, post.ID); err != nil {
		return err
	}
	if first {
		if _, err := tx.ExecContext(ctx, `insert into worker_initial_context(work_id,preparation_work_id,deadline,selection) values(?,?,?,?)`,
			work.ID, preparationID, deadline, selection); err != nil {
			return err
		}
	}
	if work.RouterAgentID == "" {
		return ensureWorkspace(ctx, tx, work.ThreadID, work.NodeID)
	}
	return nil
}

func insertWork(ctx context.Context, tx *sql.Tx, work Work, postID any) error {
	return save(ctx, tx, "insert into work(id,thread_id,post_id,thread_agent_id,session_id,node_id,sequence,state,body) values(?,?,?,nullif(?,''),?,?,?,?,?)",
		work, work.ID, work.ThreadID, postID, work.ThreadAgentID, work.SessionID, work.NodeID, work.Sequence, work.State)
}

func prepareWorkerContext(ctx context.Context, tx *sql.Tx, preparation Work, selection workerContextSelection) (any, error) {
	var open bool
	if err := tx.QueryRowContext(ctx, `select exists(select 1 from worker_initial_context initial
 join work worker on worker.id=initial.work_id
 where initial.preparation_work_id=? and initial.work_id=? and initial.selection is null and initial.deadline>? and worker.state='queued')`,
		preparation.ID, preparation.PreparesWorkID, time.Now().UnixMilli()).Scan(&open); err != nil {
		return nil, err
	}
	if !open {
		return nil, problem("conflict", "这项交办的上下文准备已经结束")
	}
	frozen, err := resolveWorkerContext(ctx, tx, preparation.ThreadID, preparation.PostID, selection)
	if err != nil {
		return nil, err
	}
	if err := save(ctx, tx, "update worker_initial_context set selection=?2 where work_id=?1", frozen, preparation.PreparesWorkID); err != nil {
		return nil, err
	}
	return struct {
		Accepted bool `json:"accepted"`
	}{true}, nil
}

func setPostedWorkerContext(ctx context.Context, tx *sql.Tx, post Post, selection *workerContextSelection) error {
	if selection == nil {
		return nil
	}
	if post.Work == nil || post.Mention.Kind != "registered_agent" {
		return problem("invalid_argument", "只有交办给新的 Worker 时才能指定首轮上下文")
	}
	frozen, err := resolveWorkerContext(ctx, tx, post.ThreadID, post.ID, *selection)
	if err != nil {
		return err
	}
	return save(ctx, tx, "update worker_initial_context set selection=?2 where work_id=?1", frozen, post.Work.ID)
}

func finishWorkerPreparation(ctx context.Context, tx *sql.Tx, preparationID string) error {
	_, err := tx.ExecContext(ctx, "update worker_initial_context set selection='{}' where preparation_work_id=? and selection is null", preparationID)
	return err
}

func stopWorkerPreparation(ctx context.Context, tx *sql.Tx, preparation Work, reason string) error {
	if preparation.StopID != "" {
		return nil
	}
	if preparation.State == "queued" {
		preparation.State = "cancelled"
	} else {
		stopped, err := requestWorkStop(ctx, tx, &preparation, reason)
		if err != nil || !stopped {
			return err
		}
	}
	return saveWork(ctx, tx, preparation)
}

func cancelWorkerPreparation(ctx context.Context, tx *sql.Tx, workID string) error {
	preparations, err := many[Work](ctx, tx, `select preparation.body from worker_initial_context initial
 join work preparation on preparation.id=initial.preparation_work_id where initial.work_id=?`, workID)
	if err != nil || len(preparations) == 0 {
		return err
	}
	return stopWorkerPreparation(ctx, tx, preparations[0], "用户取消了原交办")
}

// Expire queued preparations or request an ordinary scoped stop for an active one.
// The worker still waits for the original preparation run to release the Thread.
func expireWorkerPreparations(ctx context.Context, tx *sql.Tx, registration p.Register) error {
	now := time.Now().UnixMilli()
	available := make([]string, 0, len(registration.Engines))
	for _, engine := range registration.Engines {
		if engine.Available {
			available = append(available, engine.ID)
		}
	}
	engineIDs, err := json.Marshal(available)
	if err != nil {
		return err
	}
	preparations, err := many[Work](ctx, tx, `select preparation.body from worker_initial_context initial
 join work preparation on preparation.id=initial.preparation_work_id
 join session on session.id=preparation.session_id
 join registered_agent agent on agent.id=session.registered_agent_id
 where preparation.node_id=? and preparation.stop_id='' and (
   initial.deadline<=? and preparation.state in ('queued','dispatching','running','unknown','awaiting_post')
   or preparation.state='queued' and json_extract(agent.body,'$.engineId') not in
     (select value from json_each(?)))`, registration.NodeID, now, string(engineIDs))
	if err != nil {
		return err
	}
	for _, preparation := range preparations {
		if err := finishWorkerPreparation(ctx, tx, preparation.ID); err != nil {
			return err
		}
		if err := stopWorkerPreparation(ctx, tx, preparation, "上下文准备超时或执行引擎不可用"); err != nil {
			return err
		}
	}
	return nil
}

func loadInitialWorkerContext(ctx context.Context, tx *sql.Tx, workID string) (*workerContext, error) {
	selection, err := one[workerContext](ctx, tx, "select selection from worker_initial_context where work_id=?", workID)
	var business *Error
	if errors.As(err, &business) && business.Code == "not_found" {
		return nil, nil
	}
	return &selection, err
}
