package project

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
)

func validatePlan(plan Plan) error {
	if len(plan.Cards) == 0 {
		return fmt.Errorf("Plan cards must be a non-empty array")
	}
	byKey := map[string]PlanCard{}
	for _, card := range plan.Cards {
		if strings.TrimSpace(card.Key) == "" || strings.TrimSpace(card.Title) == "" || len(card.Acceptance) == 0 {
			return fmt.Errorf("Plan cards require key, title and acceptance criteria")
		}
		if _, exists := byKey[card.Key]; exists {
			return fmt.Errorf("Duplicate plan key %q", card.Key)
		}
		for _, criterion := range card.Acceptance {
			if strings.TrimSpace(criterion) == "" {
				return fmt.Errorf("Empty acceptance criterion")
			}
		}
		byKey[card.Key] = card
	}
	visited, visiting := map[string]bool{}, map[string]bool{}
	var visit func(string) error
	visit = func(key string) error {
		card, ok := byKey[key]
		if !ok {
			return fmt.Errorf("Unknown dependency %q", key)
		}
		if visiting[key] {
			return fmt.Errorf("Cyclic plan dependencies")
		}
		if visited[key] {
			return nil
		}
		visiting[key] = true
		for _, dep := range card.Deps {
			if err := visit(dep); err != nil {
				return err
			}
		}
		delete(visiting, key)
		visited[key] = true
		return nil
	}
	for key := range byKey {
		if err := visit(key); err != nil {
			return err
		}
	}
	return nil
}

// RecordOutcome is a trusted integration boundary for an observed terminal fact.
// P2 exposes no HTTP route for it. P4 must validate message identity, evidence and
// deduplication before calling this method; request timeouts must never call it.
func (s *Service) RecordOutcome(ctx context.Context, runID, output, executionFailure string) error {
	return s.change(ctx, func(tx *sql.Tx) error {
		return recordOutcome(ctx, tx, runID, output, executionFailure)
	})
}
func recordOutcome(ctx context.Context, tx *sql.Tx, runID, output, executionFailure string, forcedState ...string) error {
	run, err := one[Run](ctx, tx, "select body from run where id=?", runID)
	if err != nil {
		return err
	}
	if terminal(run.State) {
		return nil
	}
	if run.Purpose == "discussion" {
		return recordDiscussionOutcome(ctx, tx, run, output, executionFailure, forcedState...)
	}
	task, err := requireTask(ctx, tx, run.ProjectID, run.TaskID)
	if err != nil {
		return err
	}
	report := Report{ID: id("report"), RunID: runID, State: "done", Summary: "", Decisions: []string{}, Artifacts: []json.RawMessage{}, Blockers: []string{}, Usage: map[string]any{}}
	var plan Plan
	if executionFailure == "" || run.Purpose != "plan" {
		if run.Purpose == "plan" {
			err = modelObject(output, &plan)
			if err == nil {
				err = validatePlan(plan)
			}
			if err == nil {
				report.Summary = plan.Summary
			}
		} else {
			// Decode into a separate model payload: engines cannot choose record IDs
			// or claim a generated fallback report came from the control plane.
			var raw struct {
				State     string            `json:"state"`
				Summary   string            `json:"summary"`
				Decisions []string          `json:"decisions"`
				Artifacts []json.RawMessage `json:"artifacts"`
				Blockers  []string          `json:"blockers"`
				Usage     map[string]any    `json:"usage"`
			}
			err = modelObject(output, &raw)
			if err == nil && (strings.TrimSpace(raw.Summary) == "" || (raw.State != "done" && raw.State != "blocked" && raw.State != "failed")) {
				err = fmt.Errorf("Invalid worker report state or summary")
			}
			if err == nil {
				report.State, report.Summary = raw.State, raw.Summary
				if raw.Decisions != nil {
					report.Decisions = raw.Decisions
				}
				if raw.Artifacts != nil {
					report.Artifacts = raw.Artifacts
				}
				if raw.Blockers != nil {
					report.Blockers = raw.Blockers
				}
				if raw.Usage != nil {
					report.Usage = raw.Usage
				}
			}
		}
		if err != nil && executionFailure == "" {
			executionFailure = err.Error()
		}
	}
	validWorkerReport := run.Purpose != "plan" && err == nil && report.Summary != ""
	run.State = "completed"
	if executionFailure != "" {
		run.State = "failed"
		run.Error = &executionFailure
		if !validWorkerReport {
			report.State, report.Summary, report.Generated = "failed", "Run failed: "+executionFailure, true
		}
		if len(forcedState) > 0 && forcedState[0] == "cancelled" {
			run.State = "cancelled"
			if !validWorkerReport {
				report.Summary = "Run cancelled: " + executionFailure
			}
		}
	} else if run.Purpose == "plan" {
		payload := planPayload{Plan: plan, RunID: run.ID}
		payload.Task.ID, payload.Task.Title = task.ID, task.Title
		body, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		a := Approval{ID: id("approval"), ProjectID: run.ProjectID, TaskID: task.ID, Kind: "plan", State: "pending", Payload: body, RequestedAt: now()}
		if err := insertApproval(ctx, tx, a); err != nil {
			return err
		}
		if err := emit(ctx, tx, run.ProjectID, "plan.requested", run.AgentID, a); err != nil {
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
	if err := save(ctx, tx, "insert into report(id,run_id,body) values(?,?,?)", report, report.ID, runID); err != nil {
		return err
	}
	if err := save(ctx, tx, "update run set state=?1,body=?3 where id=?2", run, run.State, run.ID); err != nil {
		return err
	}
	job, err := one[Job](ctx, tx, "select body from execution_request where run_id=?", runID)
	if err != nil {
		return err
	}
	job.State = "settled"
	if err := save(ctx, tx, "update execution_request set state=?1,body=?3 where command_id=?2", job, job.State, job.CommandID); err != nil {
		return err
	}
	if err := emit(ctx, tx, run.ProjectID, "run."+run.State, run.AgentID, run); err != nil {
		return err
	}
	return refresh(ctx, tx, &task)
}

func prompt(task Task, purpose string) string {
	context := "\n标题：" + task.Title + "\n描述：" + task.Description + "\n"
	if purpose == "plan" {
		return "[TINA:PLAN]\n你是项目协调者。查看可访问的仓库约定和已有文件，将需求拆为可执行的任务建议；只做检查和规划，不实施任务或安装依赖。" + context +
			"\n结合任务范围、验收要求以及仓库已有的 AGENTS.md、README、CI 和构建脚本，在每张卡的 description 中说明环境准备与验证建议。按任务需要判断：无需安装时明确说明，可复用已有环境；信息不足时写明交由 Worker 在实际工作区检查，不能假定 Router 和 Worker 的机器、依赖状态相同。不要求仓库额外提供 Tina 配置。\n" +
			`只输出 JSON：{"summary":"计划概述","cards":[{"key":"c1","title":"任务","description":"内容","acceptance":["可验证的验收点"],"deps":[]}]}` +
			"\n每张卡必须有验收标准；deps 表示任务间依赖，只能引用同一计划的 key，不能填写软件包或形成环。建议经过控制面校验和人工审批才能执行。"
	}
	return "[TINA:REPORT]\n你是执行者。完成已批准的真实任务：先读取工作区中的项目约定，检查已有文件，实施修改并运行与改动匹配的验证。只报告实际完成的工作与验证结果；遇到阻塞时说明原因。遵守用户授权范围，保留已有修改。" + context +
		"\n结合 Router 的任务建议、仓库已有的 AGENTS.md、README、CI、构建脚本和当前工作区状态，判断完成任务及验证是否需要准备依赖。无需安装时直接工作，已有环境可用时复用；确有需要时按仓库现有方式安装或更新所需依赖，遵守版本和锁文件约束，不要求仓库额外提供 Tina 配置。Router 的准备建议可以根据现场事实修正，并说明原因。依赖清单、锁文件或工具链变化后重新检查；验证范围与任务匹配，同时完成仓库明确要求的检查。\n" +
		"包缓存可按工具支持的方式共享；每个 worktree 的安装布局和指向项目源码的链接必须属于当前工作区，不要借用其他工作区的整套安装目录。\n" +
		"在执行服务指定的本次输出目录保存 validation.txt，写明依赖准备或复用的判断依据，以及实际准备、验证命令、工作目录、退出码和输出；未执行和失败的检查如实记录，不把安装成功当作验证通过。UI 任务还应保存 desktop.png 和 mobile.png。diff 由执行服务采集，不要把描述或本机路径当作已经交付的文件。\n" +
		`只输出 JSON：{"state":"done","summary":"执行情况","decisions":[],"artifacts":[],"blockers":[],"usage":{}}。state 只能为 done/blocked/failed。`
}
