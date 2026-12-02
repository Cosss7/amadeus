package project

import p "github.com/Cosss7/amadeus/packages/protocol"

func (run *Run) recordIssue(phase p.ExecutionPhase, failure p.Failure) {
	if run.Issues == nil {
		run.Issues = make(map[p.ExecutionPhase]p.Failure)
	}
	if _, known := run.Issues[phase]; !known {
		run.Issues[phase] = failure
	}
}

func publicExecutionFailure(phase p.ExecutionPhase, failure *p.Failure) *p.Failure {
	if failure == nil {
		return nil
	}
	message := failure.UserMessage
	if message == "" {
		switch phase {
		case p.PhasePrepare:
			message = "无法准备本轮执行环境"
		case p.PhaseSubmit:
			message = "驱动拒绝了本轮输入"
		default:
			message = "驱动执行失败"
		}
	}
	return &p.Failure{Code: failure.Code, Message: message}
}

func issueDiagnostic(run Run, phase p.ExecutionPhase, fallback string) *WorkDiagnostic {
	message := run.Issues[phase].UserMessage
	if message == "" {
		message = fallback
	}
	return &WorkDiagnostic{Phase: string(phase), Message: message}
}

func projectWorkDiagnostic(run Run, work *Work) {
	work.InputAccepted = run.InputAccepted
	work.CleanupPending = run.CapacityHeld && (run.Result != nil || run.Rejected || work.State == "stopping" || run.Issues[p.PhaseCleanup].Code != "")
	work.Diagnostic = nil
	switch work.State {
	case "failed":
		phase := "publish"
		switch {
		case run.Rejected && run.Receipt.Phase != "":
			phase = string(run.Receipt.Phase)
		case run.Rejected:
			phase = string(p.PhaseSubmit)
		case run.Result == nil:
			phase = string(p.PhasePrepare)
		case run.Result.State == p.Failed:
			phase = "execute"
		}
		if work.Failure != nil {
			work.Diagnostic = &WorkDiagnostic{Phase: phase, Message: work.Failure.Message}
		}
	case "unknown", "interrupted":
		if !run.InputAccepted && run.Issues[p.PhaseSubmit].Code != "" {
			work.Diagnostic = issueDiagnostic(run, p.PhaseSubmit, "未能确认驱动是否接收了本轮输入")
		} else if work.State == "interrupted" && run.Issues[p.PhaseObserve].Code == "" {
			work.Diagnostic = issueDiagnostic(run, p.PhaseCleanup, "执行资源已释放，缺少可确认的执行结果")
		} else {
			work.Diagnostic = issueDiagnostic(run, p.PhaseObserve, "未能确认驱动的当前执行状态")
		}
	case "stopping":
		if run.Issues[p.PhaseStop].Code != "" {
			work.Diagnostic = issueDiagnostic(run, p.PhaseStop, "尚未确认执行进程和工具已停止")
		}
	case "awaiting_post":
		if run.Issues[p.PhaseCleanup].Code != "" {
			work.Diagnostic = issueDiagnostic(run, p.PhaseCleanup, "已收到执行结果，正在确认资源释放")
		}
	case "correcting":
		if run.PublicationFailure != nil {
			work.Diagnostic = &WorkDiagnostic{Phase: "publish", Message: run.PublicationFailure.Message}
		}
	}
}
