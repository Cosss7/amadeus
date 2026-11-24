package project

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"reflect"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

func (s *Service) Run(ctx context.Context, runID string) (Run, error) {
	return one[Run](ctx, s.db, "select body from execution_run where id=?", runID)
}

func (s *Service) Session(ctx context.Context, sessionID string) (Session, error) {
	return one[Session](ctx, s.db, "select body from session where id=?", sessionID)
}

func (s *Service) PendingRuns(ctx context.Context, nodeID string) ([]Run, error) {
	return many[Run](ctx, s.db, "select body from execution_run where node_id=? and node_held=1 order by rowid", nodeID)
}

func saveRun(ctx context.Context, tx *sql.Tx, run Run) error {
	body, err := json.Marshal(run)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "update execution_run set node_held=?,thread_held=?,body=? where id=?", run.NodeHeld, run.ThreadHeld, string(body), run.ID)
	return err
}

func saveSession(ctx context.Context, tx *sql.Tx, session Session) error {
	body, err := json.Marshal(session)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "update session set body=? where id=?", string(body), session.ID)
	return err
}

func saveWork(ctx context.Context, tx *sql.Tx, work Work) error {
	work.CanStop = false
	body, err := json.Marshal(work)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "update work set state=?,stop_id=?,body=? where id=?", work.State, work.StopID, string(body), work.ID)
	return err
}

func saveRunWork(ctx context.Context, tx *sql.Tx, run Run, work Work) error {
	var latest string
	if err := tx.QueryRowContext(ctx, "select id from execution_run where work_id=? order by rowid desc limit 1", run.WorkID).Scan(&latest); err != nil {
		return err
	}
	if latest != run.ID {
		return nil
	}
	return saveWork(ctx, tx, work)
}

func (s *Service) ClaimNextRun(ctx context.Context, registration p.Register, onlineNodes ...string) (*Run, error) {
	if err := registration.Validate(); err != nil {
		return nil, err
	}
	online, err := json.Marshal(append(onlineNodes, registration.NodeID))
	if err != nil {
		return nil, err
	}
	var claimed *Run
	err = s.change(ctx, func(tx *sql.Tx) error {
		var held int
		if err := tx.QueryRowContext(ctx, "select count(*) from execution_run where node_id=? and node_held=1", registration.NodeID).Scan(&held); err != nil {
			return err
		}
		if held >= registration.MaxConcurrent {
			return nil
		}
		works, err := many[Work](ctx, tx, `select work.body from work join workspace on workspace.thread_id=work.thread_id and workspace.node_id=work.node_id
 join thread on thread.id=work.thread_id join project_member
 on project_member.project_id=thread.project_id and project_member.user_id=thread.owner_id
 where workspace.state='ready' and workspace.node_id=? and work.stop_id='' and (
 (work.state='queued' and not exists(select 1 from execution_run where execution_run.thread_id=work.thread_id and thread_held=1)
 and not exists(select 1 from work earlier where earlier.thread_id=work.thread_id and earlier.sequence<work.sequence and earlier.state='queued'
 and earlier.node_id in (select value from json_each(?))))
 or (work.state='correcting' and not exists(select 1 from execution_run where execution_run.thread_id=work.thread_id and node_held=1)))
 order by work.rowid`, registration.NodeID, string(online))
		if err != nil {
			return err
		}
		for _, work := range works {
			if work.AccessRevoked {
				continue
			}
			thread, err := one[Thread](ctx, tx, "select body from thread where id=?", work.ThreadID)
			if err != nil {
				return err
			}
			project, err := loadProject(ctx, tx, thread.ProjectID)
			if err != nil {
				return err
			}
			workspace, err := one[Workspace](ctx, tx, "select body from workspace where thread_id=? and node_id=?", work.ThreadID, work.NodeID)
			if err != nil {
				return err
			}
			participant, err := one[Participant](ctx, tx, "select body from participant where id=?", work.ParticipantID)
			if err != nil {
				return err
			}
			agent, err := one[RegisteredAgent](ctx, tx, "select body from registered_agent where id=?", participant.RegisteredAgentID)
			if err != nil {
				return err
			}
			available := false
			for _, engine := range registration.Engines {
				if engine.ID == agent.EngineID && engine.Available {
					available = true
				}
			}
			if !available {
				continue
			}
			session, err := one[Session](ctx, tx, "select body from session where id=?", work.SessionID)
			if err != nil {
				return err
			}
			if session.MayExist && session.Handle == nil {
				work.State, work.Failure = "failed", &p.Failure{Code: "session_unavailable", Message: "原工作会话没有可恢复句柄，请通过注册名邀请新参与者"}
				if work.PendingFeedbackFor != "" {
					if err := failCorrection(ctx, tx, &work); err != nil {
						return err
					}
				}
				if err := saveWork(ctx, tx, work); err != nil {
					return err
				}
				continue
			}
			var publicationError *feedbackInput
			if work.PendingFeedbackFor != "" {
				source, err := one[Run](ctx, tx, "select body from execution_run where id=?", work.PendingFeedbackFor)
				if err != nil {
					return err
				}
				if source.WorkID != work.ID || source.PublicationFailure == nil {
					return problem("conflict", "工作缺少原回复校验错误")
				}
				publicationError = &feedbackInput{RunID: source.ID, Code: source.PublicationFailure.Code, Message: source.PublicationFailure.Message, Instruction: "上一轮最终回复未发布，请修正上述错误并重新给出完整最终回复"}
			}
			posts, err := many[Post](ctx, tx, "select body from post where thread_id=? and sequence>? order by sequence", work.ThreadID, session.LastPostSequence)
			if err != nil {
				return err
			}
			trigger, err := one[Post](ctx, tx, "select body from post where id=?", work.PostID)
			if err != nil {
				return err
			}
			through := session.LastPostSequence
			for _, post := range posts {
				through = post.Sequence
			}
			targets, err := agentMentionTargets(ctx, tx, work.ThreadID, agent.OwnerID)
			if err != nil {
				return err
			}
			input, err := json.Marshal(struct {
				Project          Project                      `json:"project"`
				WorkingDirectory string                       `json:"workingDirectory"`
				Thread           Thread                       `json:"thread"`
				Participant      Participant                  `json:"participant"`
				Trigger          Post                         `json:"triggerPost"`
				Posts            []Post                       `json:"posts"`
				PublicationError *feedbackInput               `json:"publicationError,omitempty"`
				Tools            map[string]map[string]string `json:"tools"`
				MentionTargets   []Mention                    `json:"mentionTargets"`
			}{project, workspace.Cwd, thread, participant, trigger, posts, publicationError,
				map[string]map[string]string{"post": {"instructions": agentPostInstructions}}, targets})
			if err != nil {
				return err
			}
			run := Run{ID: id("run"), WorkID: work.ID, ThreadID: work.ThreadID, RegisteredAgentID: agent.ID, MentionTargets: targets, BackgroundFrom: session.LastPostSequence + 1, BackgroundThrough: through, State: "prepared", NodeHeld: true, ThreadHeld: true, CreatedAt: now(), FeedbackFor: work.PendingFeedbackFor, SessionMayExistBefore: session.MayExist}
			run.Dispatch = p.Dispatch{CommandID: id("command"), Execution: p.Execution{ProjectID: project.ID, RunID: run.ID, AgentID: participant.ID, NodeID: registration.NodeID, SessionID: session.ID, ActivityID: id("activity")}, Config: p.SessionConfig{EngineID: agent.EngineID, Cwd: workspace.Repository, Model: agent.Model, Options: agent.Options}, Input: string(input), Resume: session.Handle, Workspace: &p.WorkspaceRequest{ID: workspace.ID}}
			if err := run.Dispatch.Validate(); err != nil {
				return err
			}
			encoded, err := p.Encode(run.Dispatch.CommandID, run.Dispatch)
			if err != nil {
				return err
			}
			if len(encoded) > 4<<20 {
				run.State, run.NodeHeld, run.ThreadHeld = "failed", false, false
				run.Failure = &p.Failure{Code: "input_too_large", Message: "Thread 背景超过执行消息大小限制，本次工作未提交"}
			}
			if run.FeedbackFor != "" {
				if err := releaseThreadOwner(ctx, tx, run.ThreadID); err != nil {
					return err
				}
			}
			if err := save(ctx, tx, "insert into execution_run(id,work_id,thread_id,node_id,command_id,session_id,node_held,thread_held,body) values(?,?,?,?,?,?,?,?,?)", run, run.ID, work.ID, work.ThreadID, registration.NodeID, run.Dispatch.CommandID, session.ID, run.NodeHeld, run.ThreadHeld); err != nil {
				return err
			}
			work.State, work.Failure = "dispatching", nil
			if run.Failure != nil {
				work.State = "failed"
				work.Failure = run.Failure
				work.PendingFeedbackFor = ""
			}
			if err := saveWork(ctx, tx, work); err != nil {
				return err
			}
			if run.Failure != nil {
				return nil
			}
			claimed = &run
			return nil
		}
		return nil
	})
	return claimed, err
}

func (s *Service) MarkRunDispatched(ctx context.Context, runID string) (bool, error) {
	marked := false
	err := s.change(ctx, func(tx *sql.Tx) error {
		run, err := one[Run](ctx, tx, "select body from execution_run where id=?", runID)
		if err != nil {
			return err
		}
		if run.Result != nil || !run.NodeHeld {
			return nil
		}
		work, err := one[Work](ctx, tx, "select body from work where id=?", run.WorkID)
		if err != nil {
			return err
		}
		if work.StopID != "" || work.AccessRevoked {
			return nil
		}
		if !run.Sent {
			run.Sent, run.State = true, "sent"
			session, err := one[Session](ctx, tx, "select body from session where id=?", run.Dispatch.Execution.SessionID)
			if err != nil {
				return err
			}
			session.MayExist = true
			if err := saveSession(ctx, tx, session); err != nil {
				return err
			}
			if err := saveRun(ctx, tx, run); err != nil {
				return err
			}
		}
		marked = true
		return nil
	})
	return marked, err
}

func (s *Service) MarkNodeUncertain(ctx context.Context, nodeID string) error {
	return s.change(ctx, func(tx *sql.Tx) error {
		runs, err := many[Run](ctx, tx, "select body from execution_run where node_id=? and node_held=1", nodeID)
		if err != nil {
			return err
		}
		for _, run := range runs {
			if run.Sent && run.Result == nil {
				run.State, run.NeedsReconcile = "unknown", true
				if err := saveRun(ctx, tx, run); err != nil {
					return err
				}
				work, err := one[Work](ctx, tx, "select body from work where id=?", run.WorkID)
				if err != nil {
					return err
				}
				work.State = "unknown"
				if work.StopID != "" {
					work.State = "stopping"
				}
				if err := saveRunWork(ctx, tx, run, work); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func bindHandle(session *Session, run Run, handle *p.SessionHandle) error {
	if handle == nil {
		return nil
	}
	if run.Result != nil && run.Result.SessionNotCreated {
		return problem("conflict", "已确认未创建的会话不能出现原生句柄")
	}
	if handle.SessionID != session.ID || handle.EngineID != run.Dispatch.Config.EngineID {
		return problem("conflict", "原生会话与执行关联不匹配")
	}
	if session.Handle != nil && !reflect.DeepEqual(session.Handle, handle) {
		return problem("conflict", "参与者不能切换原生会话或历史位置")
	}
	session.Handle = handle
	session.NodeID, session.WorkspaceID = run.Dispatch.Execution.NodeID, run.Dispatch.Workspace.ID
	return nil
}

func semanticFact(message p.Message, encoded []byte) (string, p.Execution, string, uint64) {
	switch value := message.(type) {
	case *p.Receipt:
		return fmt.Sprintf("receipt:%x", sha256.Sum256(encoded)), value.Execution, value.CommandID, 0
	case *p.Event:
		key, _ := json.Marshal([]any{value.Execution.NodeID, value.InstanceID, value.Seq})
		return string(key), value.Execution, value.CommandID, value.Seq
	case *p.Result:
		key, _ := json.Marshal([]any{value.Execution.NodeID, value.InstanceID, value.Seq})
		return string(key), value.Execution, value.CommandID, value.Seq
	}
	return "", p.Execution{}, "", 0
}

func (s *Service) AcceptExecutionFact(ctx context.Context, nodeID, messageID string, message p.Message) error {
	if messageID == "" {
		return problem("invalid_argument", "事实消息身份不能为空")
	}
	return s.change(ctx, func(tx *sql.Tx) error { return acceptExecutionFactTx(ctx, tx, nodeID, messageID, message) })
}

func acceptExecutionFactTx(ctx context.Context, tx *sql.Tx, nodeID, messageID string, message p.Message) error {
	encoded, err := p.Encode("fact", message)
	if err != nil {
		return err
	}
	frame, err := p.Decode(encoded)
	if err != nil {
		return err
	}
	message = frame.Message
	key, execution, commandID, seq := semanticFact(message, encoded)
	if key == "" || execution.NodeID != nodeID {
		return problem("conflict", "执行事实类型或节点不匹配")
	}
	stops, err := many[WorkStop](ctx, tx, "select body from work_stop where id=?", commandID)
	if err != nil {
		return err
	}
	if len(stops) != 0 {
		receipt, ok := message.(*p.Receipt)
		if !ok {
			return problem("conflict", "停止命令只能回传停止回执")
		}
		return acceptStopReceiptTx(ctx, tx, nodeID, messageID, key, encoded, stops[0], receipt)
	}

	run, err := one[Run](ctx, tx, "select body from execution_run where id=?", execution.RunID)
	if err != nil {
		return err
	}
	if !run.Sent || run.Dispatch.Execution != execution || run.Dispatch.CommandID != commandID {
		return problem("conflict", "执行事实与原命令不匹配")
	}
	seen, err := storeFact(ctx, tx, nodeID, messageID, key, encoded)
	if err != nil || seen {
		return err
	}
	session, err := one[Session](ctx, tx, "select body from session where id=?", execution.SessionID)
	if err != nil {
		return err
	}
	work, err := one[Work](ctx, tx, "select body from work where id=?", run.WorkID)
	if err != nil {
		return err
	}
	instance := ""
	nativeObserved := false
	switch value := message.(type) {
	case *p.Receipt:
		instance = value.InstanceID
		nativeObserved = instance != "" || value.Handle != nil || value.Admission == p.Accepted
		if err := bindHandle(&session, run, value.Handle); err != nil {
			return err
		}
		if run.Rejected && value.Admission == p.Accepted {
			return problem("conflict", "已拒绝的输入不能变为已接受")
		}
		if value.Admission == p.Accepted {
			run.InputAccepted = true
		}
		if value.Admission == p.Rejected && (run.InputAccepted || run.Result != nil) {
			return problem("conflict", "已有输入接受证据，不能再拒绝输入")
		}
		if run.Result == nil && !run.Rejected {
			if value.Admission == p.Accepted && !run.Started && !run.NeedsReconcile {
				run.State = "accepted"
				work.State = "dispatching"
			}
			if value.Admission == p.Unknown && !run.InputAccepted {
				run.State = "unknown"
				work.State = "unknown"
			}
			if value.Admission == p.Rejected {
				run.Rejected = true
				run.Failure = value.Failure
			}
			if run.Receipt == nil || value.Admission != p.Admitted {
				run.Receipt = value
			}
		}
		if value.Stop != nil && run.Cleanup == nil {
			run.Cleanup = value.Stop
		}
	case *p.Event:
		instance = value.InstanceID
		nativeObserved = value.Kind != p.StopReported
		if run.Rejected && value.Kind == p.ActivityStarted {
			return problem("conflict", "已拒绝的输入不能开始")
		}
		if value.Kind == p.SessionOpened {
			if err := bindHandle(&session, run, value.Handle); err != nil {
				return err
			}
		}
		if run.Result != nil && value.Seq > run.Result.Seq && value.Kind != p.StopReported {
			return problem("conflict", "终态后不能继续产生执行内容")
		}
		if value.Kind == p.ActivityStarted {
			run.InputAccepted, run.Started = true, true
			if run.Result == nil && !run.NeedsReconcile {
				run.State = "running"
				work.State = "running"
			}
		}
		if value.Kind == p.StopReported && value.Seq >= run.CleanupSeq && (run.Cleanup == nil || !run.Cleanup.ConfirmsStop() || value.Stop.ConfirmsStop()) {
			run.Cleanup = value.Stop
			run.CleanupSeq = value.Seq
		}
	case *p.Result:
		instance = value.InstanceID
		if run.Rejected && value.State != p.Cancelled {
			return problem("conflict", "已拒绝的输入不能产生模型结果")
		}
		if run.Result != nil {
			return problem("conflict", "一次活动不能有多个终态")
		}
		if value.SessionNotCreated {
			if err := acceptSessionNotCreated(ctx, tx, run, &session); err != nil {
				return err
			}
		} else {
			nativeObserved = true
		}
		if err := bindHandle(&session, run, value.Handle); err != nil {
			return err
		}
		run.Result = value
		run.NeedsReconcile = false
		if value.Stop != nil && value.Seq >= run.CleanupSeq && (run.Cleanup == nil || !run.Cleanup.ConfirmsStop() || value.Stop.ConfirmsStop()) {
			run.Cleanup = value.Stop
			run.CleanupSeq = value.Seq
		}
		if value.State == p.Completed {
			run.InputAccepted = true
		}
	}
	if nativeObserved {
		if run.Result != nil && run.Result.SessionNotCreated {
			return problem("conflict", "未创建声明与原生活动证据冲突")
		}
		run.NativeObserved, session.MayExist = true, true
	}
	if instance != "" {
		if run.InstanceID != "" && run.InstanceID != instance {
			return problem("conflict", "执行实例已改变")
		}
		run.InstanceID = instance
	}
	if seq > run.LastSeq {
		run.LastSeq = seq
	}
	if run.InputAccepted && run.BackgroundThrough > session.LastPostSequence {
		session.LastPostSequence = run.BackgroundThrough
	}
	if run.Result != nil {
		if err := updateResultWork(ctx, tx, &run, &work); err != nil {
			return err
		}
	} else if run.Rejected {
		run.State = "failed"
		work.State = "failed"
		work.Failure = run.Failure
		beforeOpen := beforeOpenRejection(run)
		run.Retryable = run.InstanceID == "" && (run.Failure.Code == "capacity" || run.Failure.Code == "node_shutdown")
		if run.InstanceID == "" && beforeOpen || run.Cleanup != nil && run.Cleanup.ConfirmsStop() {
			run.NodeHeld = false
			run.ThreadHeld = false
		}
		if run.InstanceID == "" && beforeOpen {
			if err := clearUnopenedSession(ctx, tx, run, &session); err != nil {
				return err
			}
		}
		if run.Retryable {
			work.State = "queued"
			work.Failure = nil
			if run.FeedbackFor != "" {
				var latest string
				if err := tx.QueryRowContext(ctx, "select id from execution_run where work_id=? order by rowid desc limit 1", run.WorkID).Scan(&latest); err != nil {
					return err
				}
				if latest == run.ID && work.PendingFeedbackFor == run.FeedbackFor {
					work.State = "correcting"
					run.ThreadHeld = true
				}
			}
		}
	}
	if work.StopID != "" {
		if err := projectStoppedWork(ctx, tx, &run, &work); err != nil {
			return err
		}
	}
	if err := saveSession(ctx, tx, session); err != nil {
		return err
	}
	if err := saveRun(ctx, tx, run); err != nil {
		return err
	}
	return saveRunWork(ctx, tx, run, work)
}

func beforeOpenRejection(run Run) bool {
	if !run.Rejected || run.Failure == nil {
		return false
	}
	switch run.Failure.Code {
	case "capacity", "node_shutdown", "workspace_unavailable", "local_policy", "tool_environment", "engine_not_opened":
		return true
	default:
		return false
	}
}

// Releasing a definitely unaccepted attempt does not erase native evidence from
// the same logical session, including facts that arrived after this run froze.
func clearUnopenedSession(ctx context.Context, tx *sql.Tx, run Run, session *Session) error {
	if run.NativeObserved || run.InputAccepted || run.Started || run.Dispatch.Resume != nil || run.SessionMayExistBefore || session.Handle != nil {
		return nil
	}
	previous, err := many[Run](ctx, tx, "select body from execution_run where session_id=? and id<>?", session.ID, run.ID)
	if err != nil {
		return err
	}
	for _, earlier := range previous {
		if earlier.NativeObserved || earlier.InputAccepted || earlier.Started || earlier.Dispatch.Resume != nil || earlier.SessionMayExistBefore || earlier.Sent && (earlier.Result == nil || !earlier.Result.SessionNotCreated) && (!beforeOpenRejection(earlier) || earlier.InstanceID != "") {
			return nil
		}
	}
	var latest string
	if err := tx.QueryRowContext(ctx, "select id from execution_run where session_id=? order by rowid desc limit 1", session.ID).Scan(&latest); err != nil {
		return err
	}
	if latest == run.ID {
		session.MayExist = false
	}
	return nil
}
