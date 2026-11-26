package project

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"slices"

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
	if work.PreparesWorkID != "" && !run.NodeHeld && !run.ThreadHeld && run.State != "abandoned" {
		if err := finishWorkerPreparation(ctx, tx, work.ID); err != nil {
			return err
		}
		if work.State == "queued" {
			work.State = "failed"
			work.Failure = run.Failure
		}
	}
	projectWorkDiagnostic(run, &work)
	return saveWork(ctx, tx, work)
}

func (s *Service) ClaimNextRun(ctx context.Context, registration p.Register) (*Run, error) {
	if err := registration.Validate(); err != nil {
		return nil, err
	}
	var claimed *Run
	err := s.change(ctx, func(tx *sql.Tx) error {
		if err := expireWorkerPreparations(ctx, tx, registration); err != nil {
			return err
		}
		var held int
		if err := tx.QueryRowContext(ctx, "select count(*) from execution_run where node_id=? and node_held=1", registration.NodeID).Scan(&held); err != nil {
			return err
		}
		if held >= registration.MaxConcurrent {
			return nil
		}
		works, err := many[Work](ctx, tx, `select work.body from work
 left join workspace on workspace.thread_id=work.thread_id and workspace.node_id=work.node_id
 where work.node_id=? and (work.thread_agent_id is null or workspace.state='ready') and work.stop_id=''
 and not exists(select 1 from worker_initial_context where work_id=work.id and selection is null) and (
 (work.state='queued' and not exists(select 1 from execution_run
 where (execution_run.thread_id=work.thread_id or execution_run.session_id=work.session_id) and thread_held=1)
 and not exists(select 1 from work earlier where earlier.rowid<work.rowid and earlier.state='queued'
 and earlier.node_id=work.node_id and (earlier.thread_id=work.thread_id or earlier.session_id=work.session_id)))
 or (work.state='correcting' and not exists(select 1 from execution_run where execution_run.thread_id=work.thread_id and node_held=1)))
 order by work.rowid`, registration.NodeID)
		if err != nil {
			return err
		}
		for _, work := range works {
			thread, err := one[Thread](ctx, tx, "select body from thread where id=?", work.ThreadID)
			if err != nil {
				return err
			}
			project, err := loadProject(ctx, tx, thread.ProjectID)
			if err != nil {
				return err
			}
			session, err := one[Session](ctx, tx, "select body from session where id=?", work.SessionID)
			if err != nil {
				return err
			}
			var agent RegisteredAgent
			var config p.SessionConfig
			if work.RouterAgentID != "" {
				if session.RouterConfig == nil {
					return problem("conflict", "Christina 的项目会话缺少执行配置")
				}
				config = p.SessionConfig{EngineID: session.RouterConfig.EngineID, Model: session.RouterConfig.Model, Options: session.RouterConfig.Options}
			} else {
				agent, err = one[RegisteredAgent](ctx, tx, "select body from registered_agent where id=?", session.RegisteredAgentID)
				if err != nil {
					return err
				}
				config = p.SessionConfig{EngineID: agent.EngineID, Model: agent.Model, Options: agent.Options}
			}
			available := false
			for _, engine := range registration.Engines {
				if engine.ID == config.EngineID && engine.Available {
					available = true
				}
			}
			if !available {
				continue
			}
			if session.MayExist && session.Handle == nil {
				work.State, work.Failure = "failed", &p.Failure{Code: "session_unavailable", Message: "原工作会话没有可恢复句柄，请通过注册名邀请新的 Thread Agent"}
				if work.RouterAgentID != "" {
					work.Failure.Message = "Christina 的项目会话没有可恢复句柄"
				}
				work.Diagnostic = &WorkDiagnostic{Phase: string(p.PhasePrepare), Message: work.Failure.Message}
				if work.PendingFeedbackFor != "" {
					if err := failCorrection(ctx, tx, &work); err != nil {
						return err
					}
				}
				if err := saveWork(ctx, tx, work); err != nil {
					return err
				}
				if work.PreparesWorkID != "" {
					if err := finishWorkerPreparation(ctx, tx, work.ID); err != nil {
						return err
					}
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
			trigger, err := one[Post](ctx, tx, "select body from post where id=?", work.PostID)
			if err != nil {
				return err
			}
			run := Run{ID: id("run"), WorkID: work.ID, ThreadID: work.ThreadID, RegisteredAgentID: agent.ID, State: "prepared", NodeHeld: true, ThreadHeld: true, CreatedAt: now(), FeedbackFor: work.PendingFeedbackFor, SessionMayExistBefore: session.MayExist}
			run.Dispatch = p.Dispatch{CommandID: id("command"), Execution: p.Execution{ProjectID: project.ID, RunID: run.ID, AgentID: work.ThreadAgentID, NodeID: registration.NodeID, SessionID: session.ID, ActivityID: id("activity")}, Config: config, Resume: session.Handle}
			if work.RouterAgentID != "" {
				err = prepareRouterRun(&run, work, trigger, publicationError)
			} else {
				err = prepareWorkerRun(ctx, tx, &run, work, project, thread, session, agent, trigger, publicationError)
			}
			if err != nil {
				return err
			}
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
			if err := saveRunWork(ctx, tx, run, work); err != nil {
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

func prepareRouterRun(run *Run, work Work, trigger Post, publicationError *feedbackInput) error {
	run.Dispatch.Execution.AgentID = work.RouterAgentID
	run.Dispatch.Config.Role = "router"
	run.Dispatch.Config.Cwd = os.TempDir()
	instructions := "你是项目的 Router Agent Christina。当前只提供触发 Post。使用 list_threads 查找本项目的 Thread 和注册 Agent，使用 read_thread 读取讨论和该 Thread 的 Worker。创建、管理和交办工作使用对应工具。使用 edit_post 修改已发布的正文，发新帖时用结构化 mention 字段交办工作。你的最终回复会自动发布在触发 Thread。"
	task := ""
	if work.PreparesWorkID != "" {
		task = "prepare_worker_context"
		instructions = "你是项目的 Router Agent Christina。为触发 Post 已交办的 Worker 准备首轮上下文，目标由 Post 的 mention 指定。必要时调用 read_thread 读取这条 Thread，再用 prepare_worker_context 提交相关 Post 的 ID 和版本、简短说明，或者传入空对象表示什么都不加。触发 Post 会直接交给 Worker。提交后结束本轮。"
	}
	input, err := json.Marshal(struct {
		Instructions     string         `json:"instructions"`
		Task             string         `json:"task,omitempty"`
		ProjectID        string         `json:"projectId"`
		Trigger          Post           `json:"triggerPost"`
		PublicationError *feedbackInput `json:"publicationError,omitempty"`
	}{instructions, task, run.Dispatch.Execution.ProjectID, trigger, publicationError})
	run.Dispatch.Input = string(input)
	return err
}

func prepareWorkerRun(ctx context.Context, tx *sql.Tx, run *Run, work Work, project Project, thread Thread, session Session, agent RegisteredAgent, trigger Post, publicationError *feedbackInput) error {
	workspace, err := one[Workspace](ctx, tx, "select body from workspace where thread_id=? and node_id=?", work.ThreadID, work.NodeID)
	if err != nil {
		return err
	}
	threadAgent, err := one[ThreadAgent](ctx, tx, "select body from thread_agent where id=?", work.ThreadAgentID)
	if err != nil {
		return err
	}
	initial, err := loadInitialWorkerContext(ctx, tx, work.ID)
	if err != nil {
		return err
	}
	var posts []Post
	var routerNote string
	run.BackgroundFrom = session.LastPostSequence + 1
	run.BackgroundThrough = session.LastPostSequence
	if initial != nil && publicationError == nil {
		posts, routerNote = initial.Posts, initial.Note
		run.InitialPostSequences = []int64{trigger.Sequence}
		for _, post := range posts {
			run.InitialPostSequences = append(run.InitialPostSequences, post.Sequence)
		}
	} else {
		posts, err = many[Post](ctx, tx, "select body from current_post where thread_id=? and sequence>? order by sequence", work.ThreadID, session.LastPostSequence)
		if err != nil {
			return err
		}
		for _, post := range posts {
			run.BackgroundThrough = post.Sequence
		}
		posts = slices.DeleteFunc(posts, func(post Post) bool {
			return post.ID == trigger.ID || slices.Contains(session.ReceivedPostSequences, post.Sequence)
		})
	}
	targets, err := agentMentionTargets(ctx, tx, work.ThreadID, agent.OwnerID)
	if err != nil {
		return err
	}
	input, err := renderWorkerPrompt(project, thread, threadAgent, workspace.Cwd, targets, trigger, posts, routerNote, publicationError)
	if err != nil {
		return err
	}
	run.MentionTargets = targets
	run.Dispatch.Config.Cwd = workspace.Repository
	run.Dispatch.Workspace = &p.WorkspaceRequest{ID: workspace.ID}
	run.Dispatch.Input = input
	return nil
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
		if work.StopID != "" {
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
	return s.change(ctx, func(tx *sql.Tx) error { return markNodeUncertain(ctx, tx, nodeID) })
}

func markNodeUncertain(ctx context.Context, tx *sql.Tx, nodeID string) error {
	runs, err := many[Run](ctx, tx, "select body from execution_run where node_id=? and node_held=1", nodeID)
	if err != nil {
		return err
	}
	for _, run := range runs {
		if !run.Sent || run.Result != nil || run.Rejected {
			continue
		}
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
	return nil
}

func bindHandle(session *Session, run Run, handle *p.SessionHandle) error {
	if handle == nil {
		return nil
	}
	if sessionNotCreated(run) {
		return problem("conflict", "已确认未创建的会话不能出现原生句柄")
	}
	if handle.SessionID != session.ID || handle.EngineID != run.Dispatch.Config.EngineID {
		return problem("conflict", "原生会话与执行关联不匹配")
	}
	if session.Handle != nil && !reflect.DeepEqual(session.Handle, handle) {
		return problem("conflict", "Agent 不能切换原生会话或历史位置")
	}
	session.Handle = handle
	session.NodeID = run.Dispatch.Execution.NodeID
	if run.Dispatch.Workspace != nil {
		session.WorkspaceID = run.Dispatch.Workspace.ID
	}
	return nil
}

func semanticFact(message p.Message, encoded []byte) (string, p.Execution, string, uint64) {
	switch value := message.(type) {
	case *p.Receipt:
		return fmt.Sprintf("receipt:%x", sha256.Sum256(encoded)), value.Execution, value.CommandID, 0
	case *p.ExecutionIssue:
		return fmt.Sprintf("issue:%x", sha256.Sum256(encoded)), value.Execution, value.CommandID, 0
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
	return s.acceptOutboxFact(ctx, messageID, func(tx *sql.Tx) error {
		return acceptExecutionFactTx(ctx, tx, nodeID, messageID, message)
	})
}

func acceptExecutionFactTx(ctx context.Context, tx *sql.Tx, nodeID, messageID string, message p.Message) error {
	frame, err := p.NewFrame("fact", message)
	if err != nil {
		return err
	}
	message = frame.Message
	encoded, err := json.Marshal(message)
	if err != nil {
		return err
	}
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
		nativeObserved = value.Handle != nil || value.Admission == p.Accepted
		if value.SessionNotCreated && (run.NativeObserved || run.InputAccepted || run.Started) {
			return problem("conflict", "已有原生会话证据，不能声明未创建")
		}
		if err := bindHandle(&session, run, value.Handle); err != nil {
			return err
		}
		if run.Rejected && value.Admission == p.Accepted {
			return problem("conflict", "已拒绝的输入不能变为已接受")
		}
		if value.Admission == p.Accepted && !run.InputAccepted {
			run.InputAccepted = true
			if run.Result == nil && run.NodeHeld && !run.NeedsReconcile {
				run.State = "accepted"
				work.State = "dispatching"
			}
		}
		if value.Admission == p.Rejected && (run.InputAccepted || run.Result != nil) {
			return problem("conflict", "已有输入接受证据，不能再拒绝输入")
		}
		if value.Admission == p.Unknown && value.Failure != nil {
			phase := value.Phase
			if phase == "" {
				phase = p.PhaseSubmit
			}
			run.recordIssue(phase, *value.Failure)
		}
		if run.Result == nil && !run.Rejected {
			if value.Admission == p.Unknown && !run.InputAccepted && run.NodeHeld {
				run.State = "unknown"
				work.State = "unknown"
			}
			if value.Admission == p.Rejected {
				run.Rejected = true
				run.Failure = value.Failure
			}
			if run.Receipt == nil || value.Admission == p.Rejected ||
				value.Admission == p.Unknown && run.Receipt.Admission == p.Admitted {
				run.Receipt = value
			}
		}
		if value.Admission == p.Accepted {
			run.Receipt = value
		}
		run.recordCleanup(value.Stop, 0)
	case *p.ExecutionIssue:
		instance = value.InstanceID
		run.recordIssue(value.Phase, value.Failure)
		run.recordCleanup(value.Stop, 0)
		if value.Phase == p.PhaseObserve && run.Result == nil && !run.Rejected && run.NodeHeld {
			run.State, run.NeedsReconcile = "unknown", true
			work.State = "unknown"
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
			if run.Result == nil && run.NodeHeld && !run.NeedsReconcile && value.Seq > run.LastSeq {
				run.State = "running"
				work.State = "running"
			}
		}
		if value.Kind == p.StopReported {
			run.recordCleanup(value.Stop, value.Seq)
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
		run.recordCleanup(value.Stop, value.Seq)
		if value.State == p.Completed {
			run.InputAccepted = true
		}
	}
	if nativeObserved {
		if sessionNotCreated(run) {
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
	applyAcceptedPostSequences(&session, run)
	if run.Result != nil {
		if err := updateResultWork(ctx, tx, &run, &work); err != nil {
			return err
		}
	} else if run.Rejected {
		run.State, run.NeedsReconcile = "failed", false
		work.State = "failed"
		work.Failure = publicExecutionFailure(run.Receipt.Phase, run.Failure)
		run.Retryable = run.Receipt.Retryable && run.cleanupConfirmsRelease()
		if run.cleanupConfirmsRelease() {
			run.NodeHeld = false
			run.ThreadHeld = false
		}
		if run.Receipt.SessionNotCreated {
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
	} else if run.cleanupConfirmsRelease() && work.StopID == "" {
		run.NodeHeld, run.ThreadHeld, run.NeedsReconcile = false, false, false
		run.State, work.State, work.Failure, work.PendingFeedbackFor = "interrupted", "interrupted", nil, ""
	}
	if run.Result == nil && work.StopID != "" {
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

func sessionNotCreated(run Run) bool {
	return run.Result != nil && run.Result.SessionNotCreated || run.Receipt != nil && run.Receipt.SessionNotCreated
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
		if earlier.NativeObserved || earlier.InputAccepted || earlier.Started || earlier.Dispatch.Resume != nil || earlier.SessionMayExistBefore || earlier.Sent && !sessionNotCreated(earlier) {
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
