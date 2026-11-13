package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	p "github.com/Cosss7/tina/packages/protocol"
)

const maxThreadText = 64 << 10
const maxDispatchContext = 512 << 10

type ThreadEntry struct {
	ID              string   `json:"id"`
	Kind            string   `json:"kind"`
	Actor           string   `json:"actor"`
	CreatedAt       string   `json:"createdAt"`
	Text            string   `json:"text"`
	RunID           string   `json:"runId,omitempty"`
	ReportID        string   `json:"reportId,omitempty"`
	ApprovalID      string   `json:"approvalId,omitempty"`
	ReplyTo         string   `json:"replyTo,omitempty"`
	ContextEntryIDs []string `json:"contextEntryIds,omitempty"`
}

type ThreadMessage struct {
	ID            string `json:"id"`
	ProjectID     string `json:"projectId"`
	TaskID        string `json:"taskId"`
	Text          string `json:"text"`
	Actor         string `json:"actor"`
	AgentID       string `json:"agentId,omitempty"`
	CreatedAt     string `json:"createdAt"`
	Attempts      []Run  `json:"attempts"`
	State         string `json:"state"`
	WaitingReason string `json:"waitingReason"`
	ReplyEntryID  string `json:"replyEntryId,omitempty"`
}

type ThreadView struct {
	ProjectID string          `json:"projectId"`
	TaskID    string          `json:"taskId"`
	Entries   []ThreadEntry   `json:"entries"`
	Messages  []ThreadMessage `json:"messages"`
}

type discussionRequest struct {
	ID        string `json:"id"`
	MessageID string `json:"messageId"`
	ProjectID string `json:"projectId"`
	TaskID    string `json:"taskId"`
	AgentID   string `json:"agentId"`
	Actor     string `json:"actor"`
	ClientID  string `json:"clientId"`
	State     string `json:"state"`
	RunID     string `json:"runId,omitempty"`
}

func (s *Service) Thread(ctx context.Context, projectID, taskID string) (ThreadView, error) {
	view := ThreadView{ProjectID: projectID, TaskID: taskID, Entries: []ThreadEntry{}, Messages: []ThreadMessage{}}
	err := s.change(ctx, func(tx *sql.Tx) error {
		if _, err := requireTask(ctx, tx, projectID, taskID); err != nil {
			return err
		}
		var err error
		view.Entries, err = threadEntries(ctx, tx, projectID, taskID)
		if err != nil {
			return err
		}
		messages, err := many[ThreadMessage](ctx, tx, "select body from thread_message where task_id=? order by rowid", taskID)
		if err != nil {
			return err
		}
		for _, message := range messages {
			message, err = messageView(ctx, tx, message)
			if err != nil {
				return err
			}
			view.Messages = append(view.Messages, message)
		}
		return nil
	})
	return view, err
}

func (s *Service) PostMessage(ctx context.Context, projectID, taskID, clientID, text, agentID, actor string) (ThreadMessage, error) {
	var message ThreadMessage
	text = strings.TrimSpace(text)
	if strings.TrimSpace(clientID) == "" || len(clientID) > 128 || text == "" || len(text) > maxThreadText {
		return message, problem("invalid_argument", "clientId and non-empty text of at most 64 KiB are required")
	}
	err := s.change(ctx, func(tx *sql.Tx) error {
		if _, err := requireTask(ctx, tx, projectID, taskID); err != nil {
			return err
		}
		previous, err := one[ThreadMessage](ctx, tx, "select body from thread_message where task_id=? and actor=? and client_id=?", taskID, actor, clientID)
		if err == nil {
			if previous.Text != text || previous.AgentID != agentID {
				return problem("conflict", "clientId was already used for a different message")
			}
			message, err = messageView(ctx, tx, previous)
			return err
		}
		if !notFound(err) {
			return err
		}
		if agentID != "" {
			if _, err := one[Agent](ctx, tx, "select body from agent where id=? and project_id=?", agentID, projectID); err != nil {
				return err
			}
		}
		message = ThreadMessage{ID: id("message"), ProjectID: projectID, TaskID: taskID, Text: text, Actor: actor, AgentID: agentID, CreatedAt: now(), Attempts: []Run{}, State: "saved"}
		if err := save(ctx, tx, "insert into thread_message(id,project_id,task_id,actor,client_id,body) values(?,?,?,?,?,?)", message, message.ID, projectID, taskID, actor, clientID); err != nil {
			return err
		}
		entry := ThreadEntry{ID: message.ID, Kind: "message", Actor: actor, CreatedAt: message.CreatedAt, Text: text}
		if err := insertThreadEntry(ctx, tx, taskID, entry); err != nil {
			return err
		}
		if agentID != "" {
			if err := insertDiscussionRequest(ctx, tx, message, clientID, actor); err != nil {
				return err
			}
		}
		if err := emit(ctx, tx, projectID, "thread.message.created", actor, message); err != nil {
			return err
		}
		message, err = messageView(ctx, tx, message)
		return err
	})
	return message, err
}

func (s *Service) RetryMessage(ctx context.Context, projectID, taskID, messageID, clientID, actor string) (ThreadMessage, error) {
	var message ThreadMessage
	if strings.TrimSpace(clientID) == "" || len(clientID) > 128 {
		return message, problem("invalid_argument", "clientId is required")
	}
	err := s.change(ctx, func(tx *sql.Tx) error {
		if _, err := requireTask(ctx, tx, projectID, taskID); err != nil {
			return err
		}
		var err error
		message, err = one[ThreadMessage](ctx, tx, "select body from thread_message where id=? and task_id=? and project_id=?", messageID, taskID, projectID)
		if err != nil {
			return err
		}
		_, err = one[discussionRequest](ctx, tx, "select body from thread_request where message_id=? and actor=? and client_id=?", messageID, actor, clientID)
		if err == nil {
			message, err = messageView(ctx, tx, message)
			return err
		}
		if !notFound(err) {
			return err
		}
		message, err = messageView(ctx, tx, message)
		if err != nil {
			return err
		}
		if message.AgentID == "" || (message.State != "failed" && message.State != "cancelled") {
			return problem("conflict", "Only a confirmed failed or cancelled response can be retried")
		}
		if err := insertDiscussionRequest(ctx, tx, message, clientID, actor); err != nil {
			return err
		}
		if err := emit(ctx, tx, projectID, "thread.response.retried", actor, map[string]string{"messageId": messageID}); err != nil {
			return err
		}
		message, err = messageView(ctx, tx, message)
		return err
	})
	return message, err
}

func notFound(err error) bool {
	var business *Error
	return errors.As(err, &business) && business.Code == "not_found"
}

func insertThreadEntry(ctx context.Context, tx *sql.Tx, taskID string, entry ThreadEntry) error {
	return save(ctx, tx, "insert into thread_entry(id,task_id,body) values(?,?,?)", entry, entry.ID, taskID)
}

func insertDiscussionRequest(ctx context.Context, tx *sql.Tx, message ThreadMessage, clientID, actor string) error {
	request := discussionRequest{ID: id("response"), MessageID: message.ID, ProjectID: message.ProjectID, TaskID: message.TaskID, AgentID: message.AgentID, Actor: actor, ClientID: clientID, State: "waiting"}
	return save(ctx, tx, "insert into thread_request(id,message_id,task_id,actor,client_id,state,body) values(?,?,?,?,?,?,?)", request, request.ID, message.ID, message.TaskID, actor, clientID, request.State)
}

func messageView(ctx context.Context, tx *sql.Tx, message ThreadMessage) (ThreadMessage, error) {
	message.Attempts = []Run{}
	message.State, message.WaitingReason, message.ReplyEntryID = "saved", "", ""
	requests, err := many[discussionRequest](ctx, tx, "select body from thread_request where message_id=? order by rowid", message.ID)
	if err != nil {
		return message, err
	}
	for _, request := range requests {
		if request.RunID == "" {
			message.State = "waiting"
			message.WaitingReason, err = discussionWaitingReason(ctx, tx, request)
			if err != nil {
				return message, err
			}
			continue
		}
		run, err := one[Run](ctx, tx, "select body from run where id=?", request.RunID)
		if err != nil {
			return message, err
		}
		if cleanupPending(run) {
			run.NeedsReconciliation = true
			if run.Diagnostic == "" {
				run.Diagnostic = "回应已结束，执行清理结果尚未确认"
			}
		}
		message.Attempts = append(message.Attempts, run)
		message.State, message.WaitingReason = run.State, run.Diagnostic
		if run.Error != nil && message.WaitingReason == "" {
			message.WaitingReason = *run.Error
		}
		if discussionUncertain(run) {
			message.State = "unknown"
		}
		if run.State == "completed" {
			message.ReplyEntryID = "response:" + run.ID
		}
	}
	return message, nil
}

func discussionWaitingReason(ctx context.Context, tx *sql.Tx, request discussionRequest) (string, error) {
	runs, err := many[Run](ctx, tx, "select body from run where task_id=? or json_extract(body,'$.agentId')=? order by rowid", request.TaskID, request.AgentID)
	if err != nil {
		return "", err
	}
	for _, run := range runs {
		if discussionUncertain(run) || cleanupPending(run) {
			return "等待核查此前执行或清理结果", nil
		}
		if !terminal(run.State) {
			return "等待当前任务或 Agent 的执行结束", nil
		}
	}
	agent, err := one[Agent](ctx, tx, "select body from agent where id=? and project_id=?", request.AgentID, request.ProjectID)
	if err != nil {
		return "", err
	}
	if agent.NodeID == "" {
		return "Agent 尚未绑定执行节点", nil
	}
	var earlier int
	if err := tx.QueryRowContext(ctx, "select count(*) from thread_request earlier join thread_request current on earlier.task_id=current.task_id where current.id=? and earlier.state='waiting' and earlier.rowid<current.rowid", request.ID).Scan(&earlier); err != nil {
		return "", err
	}
	if earlier > 0 {
		return "等待前序消息回应", nil
	}
	return "等待可用执行资源", nil
}

func discussionUncertain(run Run) bool {
	return run.NeedsReconciliation && (run.Diagnostic != "" || run.Admission == p.Unknown || run.State == "running" || terminal(run.State))
}

// Only one waiting response per task can be activated. Remaining requests stay
// outside the active Run index until their predecessor has actually settled.
func activateDiscussion(ctx context.Context, tx *sql.Tx, registration p.Register) error {
	requests, err := many[discussionRequest](ctx, tx, "select body from thread_request where state='waiting' order by rowid")
	if err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, request := range requests {
		if seen[request.TaskID] {
			continue
		}
		seen[request.TaskID] = true
		agent, err := one[Agent](ctx, tx, "select body from agent where id=? and project_id=?", request.AgentID, request.ProjectID)
		if err != nil {
			return err
		}
		if agent.NodeID != registration.NodeID {
			continue
		}
		allowed := false
		for _, local := range registration.Agents {
			if local.ID == agent.ID && local.ProjectID == agent.ProjectID && local.EngineID == agent.EngineID && local.Role == agent.Role {
				allowed = true
			}
		}
		if !allowed {
			continue
		}
		runs, err := many[Run](ctx, tx, "select body from run where task_id=? or json_extract(body,'$.agentId')=?", request.TaskID, request.AgentID)
		if err != nil {
			return err
		}
		blocked := false
		for _, run := range runs {
			if !terminal(run.State) || run.NeedsReconciliation || cleanupPending(run) {
				blocked = true
			}
		}
		if blocked {
			continue
		}
		message, err := one[ThreadMessage](ctx, tx, "select body from thread_message where id=?", request.MessageID)
		if err != nil {
			return err
		}
		run := Run{ID: id("run"), ProjectID: request.ProjectID, TaskID: request.TaskID, AgentID: request.AgentID, NodeID: agent.NodeID, OriginatorID: request.Actor,
			Purpose: "discussion", State: "queued", CommandID: id("command"), SessionID: id("session"), ActivityID: id("activity"), MessageID: request.MessageID}
		if err := save(ctx, tx, "insert into run(id,project_id,task_id,state,body) values(?,?,?,?,?)", run, run.ID, run.ProjectID, run.TaskID, run.State); err != nil {
			return err
		}
		job := Job{CommandID: run.CommandID, RunID: run.ID, ProjectID: run.ProjectID, AgentID: run.AgentID, State: "queued", Prompt: "[TINA:DISCUSS]\n你是项目参与者。根据已有协作背景回应指定消息，讨论不会批准计划、执行任务或验收交付。只输出 JSON：{\"reply\":\"回复内容\"}。\n需要回应的消息：" + message.Text}
		if err := save(ctx, tx, "insert into execution_request(command_id,run_id,project_id,state,body) values(?,?,?,?,?)", job, job.CommandID, run.ID, run.ProjectID, job.State); err != nil {
			return err
		}
		request.RunID, request.State = run.ID, "active"
		if err := save(ctx, tx, "update thread_request set state=?1,run_id=?2,body=?4 where id=?3", request, request.State, request.RunID, request.ID); err != nil {
			return err
		}
		return emit(ctx, tx, run.ProjectID, "thread.response.queued", run.OriginatorID, run)
	}
	return nil
}

func threadEntries(ctx context.Context, tx *sql.Tx, projectID, taskID string) ([]ThreadEntry, error) {
	entries, err := many[ThreadEntry](ctx, tx, "select body from thread_entry where task_id=? order by rowid", taskID)
	if err != nil {
		return nil, err
	}
	runs, err := many[Run](ctx, tx, "select body from run where task_id=? and coalesce(json_extract(body,'$.purpose'),'')!='discussion' order by rowid", taskID)
	if err != nil {
		return nil, err
	}
	for _, run := range runs {
		reports, err := many[Report](ctx, tx, "select body from report where run_id=?", run.ID)
		if err != nil {
			return nil, err
		}
		for _, report := range reports {
			createdAt := ""
			if run.EndedAt != nil {
				createdAt = *run.EndedAt
			}
			entries = append(entries, ThreadEntry{ID: "report:" + report.ID, Kind: "report", Actor: run.AgentID, CreatedAt: createdAt, Text: reportText(report), RunID: run.ID, ReportID: report.ID})
		}
	}
	approvals, err := many[Approval](ctx, tx, "select body from approval where project_id=? and task_id=? order by rowid", projectID, taskID)
	if err != nil {
		return nil, err
	}
	for _, approval := range approvals {
		var payload struct {
			Plan
			Note     string `json:"note"`
			ReportID string `json:"reportId"`
			RunID    string `json:"runId"`
		}
		if err := json.Unmarshal(approval.Payload, &payload); err != nil {
			return nil, err
		}
		if approval.Kind == "plan" {
			text := "计划：" + payload.Summary
			for _, card := range payload.Cards {
				text += "\n" + card.Key + "：" + card.Title + "\n" + card.Description
				for _, criterion := range card.Acceptance {
					text += "\n验收：" + criterion
				}
				if len(card.Deps) > 0 {
					text += "\n依赖：" + strings.Join(card.Deps, "、")
				}
			}
			actor := "router"
			for _, run := range runs {
				if run.Purpose == "plan" && (payload.RunID == "" || payload.RunID == run.ID) {
					actor = run.AgentID
				}
			}
			entries = append(entries, ThreadEntry{ID: "plan:" + approval.ID, Kind: "plan", Actor: actor, CreatedAt: approval.RequestedAt, Text: text, ApprovalID: approval.ID, RunID: payload.RunID})
		}
		if approval.State == "pending" {
			continue
		}
		actor, createdAt := "human:local", approval.RequestedAt
		if approval.DecidedBy != nil {
			actor = *approval.DecidedBy
		}
		if approval.DecidedAt != nil {
			createdAt = *approval.DecidedAt
		}
		label := "计划审批"
		if approval.Kind == "final" {
			label = "交付终审"
		}
		state := map[string]string{"approved": "通过", "rejected": "打回"}[approval.State]
		if state == "" {
			state = approval.State
		}
		text := label + "：" + state
		if payload.Note != "" {
			text += "\n修改意见：" + payload.Note
		}
		entry := ThreadEntry{ID: "review:" + approval.ID, Kind: "review", Actor: actor, CreatedAt: createdAt, Text: text, ApprovalID: approval.ID, ReportID: payload.ReportID}
		if payload.ReportID != "" {
			for _, run := range runs {
				for _, reportEntry := range entries {
					if reportEntry.ReportID == payload.ReportID && reportEntry.RunID == run.ID {
						entry.RunID = run.ID
					}
				}
			}
		}
		entries = append(entries, entry)
	}
	sort.SliceStable(entries, func(i, j int) bool {
		left, _ := time.Parse(time.RFC3339Nano, entries[i].CreatedAt)
		right, _ := time.Parse(time.RFC3339Nano, entries[j].CreatedAt)
		if left.Equal(right) {
			return entries[i].ID < entries[j].ID
		}
		return left.Before(right)
	})
	return entries, nil
}

func reportText(report Report) string {
	state := map[string]string{"done": "完成", "blocked": "阻塞", "failed": "失败"}[report.State]
	if state == "" {
		state = report.State
	}
	text := "报告状态：" + state + "\n" + report.Summary
	for _, decision := range report.Decisions {
		text += "\n执行判断：" + decision
	}
	for _, blocker := range report.Blockers {
		text += "\n阻塞：" + blocker
	}
	for _, artifact := range report.Artifacts {
		text += "\n产物：" + string(artifact)
	}
	if delivery := report.Delivery; delivery != nil {
		text += "\n执行服务采集的交付快照：" + report.RunID + "\n任务工作区：" + delivery.Cwd + "\n初始版本：" + delivery.BaseRevision
		for _, artifact := range delivery.Artifacts {
			text += "\n已保存文件：" + artifact.Name
		}
		if delivery.Diagnostic != "" {
			text += "\n交付诊断：" + delivery.Diagnostic
		}
	}
	if report.Generated {
		text += "\n来源：系统生成的兜底报告"
	}
	return text
}

func freezeThreadContext(ctx context.Context, tx *sql.Tx, run *Run, input string) (string, error) {
	project, err := one[Project](ctx, tx, "select body from project where id=?", run.ProjectID)
	if err != nil {
		return "", err
	}
	task, err := requireTask(ctx, tx, run.ProjectID, run.TaskID)
	if err != nil {
		return "", err
	}
	entries, err := threadEntries(ctx, tx, run.ProjectID, run.TaskID)
	if err != nil {
		return "", err
	}
	run.ContextEntryIDs = []string{}
	for _, entry := range entries {
		run.ContextEntryIDs = append(run.ContextEntryIDs, entry.ID)
	}
	encoded, err := json.Marshal(entries)
	if err != nil {
		return "", err
	}
	input += fmt.Sprintf("\n项目：%s\n显式记忆：%s\n任务：%s\n描述：%s\n协作记录（保留类型、来源与关联；Agent建议不代表人工决定）：\n%s", project.Name, project.RouterMemory, task.Title, task.Description, encoded)
	if len(input) > maxDispatchContext {
		return "", problem("context_too_large", "任务协作背景超过 512 KiB 的执行输入上限；本次请求未派发，请拆分任务或减少背景后重试")
	}
	return input, nil
}

func recordDiscussionOutcome(ctx context.Context, tx *sql.Tx, run Run, output, executionFailure string, forcedState ...string) error {
	reply := strings.TrimSpace(output)
	if executionFailure == "" {
		var payload map[string]json.RawMessage
		if err := modelObject(output, &payload); err == nil {
			if encoded, present := payload["reply"]; present {
				if err := json.Unmarshal(encoded, &reply); err != nil {
					executionFailure = "回应的 reply 字段必须是文本"
				}
				reply = strings.TrimSpace(reply)
			}
		}
		if reply == "" || len(reply) > maxThreadText {
			executionFailure = "回应内容为空或超过 64 KiB 上限"
		}
	}
	run.State = "completed"
	if executionFailure != "" {
		run.State, run.Error = "failed", &executionFailure
		if len(forcedState) > 0 && forcedState[0] == "cancelled" {
			run.State = "cancelled"
		}
	} else {
		entry := ThreadEntry{ID: "response:" + run.ID, Kind: "response", Actor: run.AgentID, CreatedAt: now(), Text: reply, RunID: run.ID, ReplyTo: run.MessageID, ContextEntryIDs: run.ContextEntryIDs}
		if err := insertThreadEntry(ctx, tx, run.TaskID, entry); err != nil {
			return err
		}
	}
	ended := now()
	run.EndedAt = &ended
	if run.Cancellation != nil {
		run.Cancellation.State = "settled"
		if _, err := tx.ExecContext(ctx, "update cancel_request set state='settled' where run_id=?", run.ID); err != nil {
			return err
		}
	}
	if err := updateRun(ctx, tx, run); err != nil {
		return err
	}
	job, err := one[Job](ctx, tx, "select body from execution_request where run_id=?", run.ID)
	if err != nil {
		return err
	}
	job.State = "settled"
	if err := save(ctx, tx, "update execution_request set state=?1,body=?3 where command_id=?2", job, job.State, job.CommandID); err != nil {
		return err
	}
	request, err := one[discussionRequest](ctx, tx, "select body from thread_request where run_id=?", run.ID)
	if err != nil {
		return err
	}
	request.State = "settled"
	if err := save(ctx, tx, "update thread_request set state=?1,body=?3 where id=?2", request, request.State, request.ID); err != nil {
		return err
	}
	return emit(ctx, tx, run.ProjectID, "thread.response."+run.State, run.AgentID, run)
}
