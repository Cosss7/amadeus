package project

import (
	"database/sql"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	p "github.com/Cosss7/tina/packages/protocol"
)

func TestFinalReviewIsBoundToTheLatestReport(t *testing.T) {
	s := openTest(t, ":memory:")
	task := planned(t, s, "p")
	first, err := s.Dispatch(testCtx, "p", task.ID, "human")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RecordOutcome(testCtx, first.Run.ID, goodReport, ""); err != nil {
		t.Fatal(err)
	}
	prior, err := s.InspectRun(testCtx, "p", first.Run.ID)
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.Dispatch(testCtx, "p", task.ID, "human")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Review(testCtx, "p", task.ID, prior.Report.ID, "approved", "", "human"); code(err) != "conflict" {
		t.Fatal("review accepted while a newer attempt was active", err)
	}
	if err := s.RecordOutcome(testCtx, second.Run.ID, goodReport, ""); err != nil {
		t.Fatal(err)
	}
	current, err := s.InspectRun(testCtx, "p", second.Run.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, reportID := range []string{prior.Report.ID, "report-from-another-card"} {
		if _, err := s.Review(testCtx, "p", task.ID, reportID, "approved", "", "human"); code(err) != "conflict" {
			t.Fatal("review accepted a report other than the current delivery", reportID, err)
		}
	}
	if _, err := s.Review(testCtx, "p", task.ID, "", "approved", "", "human"); code(err) != "invalid_argument" {
		t.Fatal("missing report identity was accepted", err)
	}
	board, err := s.Board(testCtx, "p")
	if err != nil || board.Cards[1].LatestReview != nil || board.Cards[1].Status != "review" {
		t.Fatal("rejected requests changed the card or its review history", board, err)
	}
	final, err := s.Review(testCtx, "p", task.ID, current.Report.ID, "approved", "", "human")
	if err != nil || final.Status != "done" {
		t.Fatal(final, err)
	}
	board, err = s.Board(testCtx, "p")
	if err != nil || board.Cards[1].LatestReview == nil {
		t.Fatal(board, err)
	}
	var target struct {
		ReportID string `json:"reportId"`
	}
	if err := json.Unmarshal(board.Cards[1].LatestReview.Payload, &target); err != nil || target.ReportID != current.Report.ID {
		t.Fatal("review did not bind to the chosen report", target, err)
	}
}

func TestRejectedReportSurvivesRestartAndGuidesRetry(t *testing.T) {
	for _, resume := range []bool{false, true} {
		name := "new session"
		if resume {
			name = "resume session"
		}
		t.Run(name, func(t *testing.T) {
			filename := filepath.Join(t.TempDir(), "control.db")
			s := openTest(t, filename)
			task := planned(t, s, "p")
			first, err := s.Dispatch(testCtx, "p", task.ID, "human")
			if err != nil {
				t.Fatal(err)
			}
			if err := s.RecordOutcome(testCtx, first.Run.ID, goodReport, ""); err != nil {
				t.Fatal(err)
			}
			if resume {
				err := s.change(testCtx, func(tx *sql.Tx) error {
					run, err := one[Run](testCtx, tx, "select body from run where id=?", first.Run.ID)
					if err != nil {
						return err
					}
					run.Handle = &p.SessionHandle{EngineID: "fake", SessionID: run.SessionID, NativeID: "native-session"}
					return save(testCtx, tx, "update run set body=?2 where id=?1", run, run.ID)
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			detail, err := s.InspectRun(testCtx, "p", first.Run.ID)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.Review(testCtx, "p", task.ID, detail.Report.ID, "rejected", " \n ", "human"); code(err) != "invalid_argument" {
				t.Fatal("rejection without actionable feedback was accepted", err)
			}
			note := "请修复空列表状态，并补充验证结果"
			returned, err := s.Review(testCtx, "p", task.ID, detail.Report.ID, "rejected", " \n"+note+"\n ", "human")
			if err != nil || returned.Status != "todo" {
				t.Fatal("rejected work did not return to todo", returned, err)
			}
			if _, err := s.Review(testCtx, "p", task.ID, detail.Report.ID, "approved", "", "human"); code(err) != "conflict" {
				t.Fatal("a decided report was approved without a new attempt", err)
			}
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
			s = openTest(t, filename)
			board, err := s.Board(testCtx, "p")
			if err != nil || board.Cards[1].Status != "todo" || board.Cards[1].LatestReview == nil || board.Cards[1].LatestReview.State != "rejected" {
				t.Fatal("rejection was lost across restart", board, err)
			}
			var feedback struct {
				ReportID string `json:"reportId"`
				Note     string `json:"note"`
			}
			if err := json.Unmarshal(board.Cards[1].LatestReview.Payload, &feedback); err != nil || feedback.Note != note || feedback.ReportID != detail.Report.ID {
				t.Fatal(feedback, err)
			}
			var next Queued
			if resume {
				next, err = s.Dispatch(testCtx, "p", task.ID, "human", first.Run.ID)
			} else {
				next, err = s.Dispatch(testCtx, "p", task.ID, "human")
			}
			if err != nil || next.Task.Status != "doing" {
				t.Fatal(next, err)
			}
			jobs, err := s.Queue(testCtx, "p")
			if err != nil || len(jobs) != 1 || !strings.Contains(jobs[0].Prompt, note) || !strings.Contains(jobs[0].Prompt, task.Description) || (jobs[0].Resume != nil) != resume {
				t.Fatal("retry did not receive the original task and feedback", jobs, err)
			}
			if err := s.RecordOutcome(testCtx, next.Run.ID, goodReport, ""); err != nil {
				t.Fatal(err)
			}
			board, err = s.Board(testCtx, "p")
			if err != nil || board.Cards[1].Status != "review" {
				t.Fatal("old rejection hid the new report from review", board, err)
			}
			final, err := s.Review(testCtx, "p", task.ID, board.Cards[1].LatestReport.ID, "approved", "", "human")
			if err != nil || final.Status != "done" {
				t.Fatal(final, err)
			}
		})
	}
}

func TestRejectedPlanGuidesTheNextRouterAttempt(t *testing.T) {
	s := openTest(t, ":memory:")
	demand := setup(t, s, "p")
	first, err := s.RequestPlan(testCtx, "p", demand.ID, "human")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.RecordOutcome(testCtx, first.Run.ID, goodPlan, ""); err != nil {
		t.Fatal(err)
	}
	board, err := s.Board(testCtx, "p")
	if err != nil {
		t.Fatal(err)
	}
	approvalID := board.Approvals[0].ID
	if _, err := s.DecidePlan(testCtx, "p", approvalID, "rejected", " \n", "human"); code(err) != "invalid_argument" {
		t.Fatal("plan rejected without revision instructions", err)
	}
	note := "拆成界面和接口两张卡，并列出依赖关系"
	if _, err := s.DecidePlan(testCtx, "p", approvalID, "rejected", note, "human"); err != nil {
		t.Fatal(err)
	}
	board, err = s.Board(testCtx, "p")
	if err != nil || len(board.Approvals) != 0 || board.Cards[0].LatestReview == nil || board.Cards[0].LatestReview.State != "rejected" || !strings.Contains(string(board.Cards[0].LatestReview.Payload), note) {
		t.Fatal("rejected plan feedback is missing from the board", board, err)
	}
	next, err := s.RequestPlan(testCtx, "p", demand.ID, "human")
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := s.Queue(testCtx, "p")
	if err != nil || len(jobs) != 1 || !strings.Contains(jobs[0].Prompt, note) {
		t.Fatal("Router retry lost the revision instructions", jobs, err)
	}
	if err := s.RecordOutcome(testCtx, next.Run.ID, goodPlan, ""); err != nil {
		t.Fatal(err)
	}
	board, err = s.Board(testCtx, "p")
	if err != nil || len(board.Approvals) != 1 {
		t.Fatal(board, err)
	}
	if _, err := s.DecidePlan(testCtx, "p", board.Approvals[0].ID, "approved", "", "human"); err != nil {
		t.Fatal(err)
	}
	board, err = s.Board(testCtx, "p")
	if err != nil || board.Cards[0].LatestReview.State != "approved" || board.Cards[0].Status != "done" {
		t.Fatal("latest approved plan was hidden by its predecessor", board, err)
	}
}
