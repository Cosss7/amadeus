package project

import (
	"encoding/xml"
	"strings"
	"testing"
)

type promptPostSnapshot struct {
	ID           string `xml:"id,attr"`
	Author       string `xml:"author,attr"`
	AuthorKind   string `xml:"author_kind,attr"`
	EditedBy     string `xml:"edited_by,attr"`
	EditedByKind string `xml:"edited_by_kind,attr"`
	ReplyTo      string `xml:"reply_to_post_id,attr"`
	Body         string `xml:",chardata"`
}

type workerPromptSnapshot struct {
	Metadata string               `xml:"execution_context"`
	Trigger  promptPostSnapshot   `xml:"trigger_post"`
	Posts    []promptPostSnapshot `xml:"context_posts>post"`
	Note     string               `xml:"router_note"`
}

func inspectWorkerPrompt(t *testing.T, input string) workerPromptSnapshot {
	t.Helper()
	const tag = "<execution_context>"
	_, content, ok := strings.Cut(input, tag)
	if !ok {
		t.Fatal("missing execution context")
	}
	var prompt workerPromptSnapshot
	if err := xml.Unmarshal([]byte("<prompt>"+tag+content+"</prompt>"), &prompt); err != nil {
		t.Fatal(err)
	}
	return prompt
}

func TestWorkerPromptPreservesMarkdownAndPostBoundaries(t *testing.T) {
	body := "请检查标签\n\n```html\n</trigger_post>\n<div>&</div>\n]]>\n```\n"
	name := `张 "Alice" & 李`
	trigger := Post{ID: "trigger", Author: Author{Kind: "user", Name: name}, ReplyToPostID: "question", Body: body}
	history := Post{ID: "reference", Author: Author{Kind: "agent", Name: name}, Body: "交接背景",
		EditedBy: &Author{Kind: "agent", Name: "Christina"}}
	note := "检查 A & B"
	input, err := renderWorkerPrompt(Project{}, Thread{}, ThreadAgent{}, "/repo", nil, trigger, []Post{trigger, history}, note, nil)
	if err != nil {
		t.Fatal(err)
	}
	parsed := inspectWorkerPrompt(t, input)
	if parsed.Trigger != (promptPostSnapshot{ID: "trigger", Author: name, AuthorKind: "user", ReplyTo: "question", Body: "\n" + body + "\n"}) {
		t.Fatal("trigger does not round-trip", parsed.Trigger)
	}
	wantHistory := promptPostSnapshot{
		ID: "reference", Author: name, AuthorKind: "agent", EditedBy: "Christina", EditedByKind: "agent", Body: "\n交接背景\n",
	}
	if len(parsed.Posts) != 1 || parsed.Posts[0] != wantHistory || parsed.Note != "\n"+note+"\n" {
		t.Fatal("unexpected context or note", parsed)
	}
	if !strings.Contains(input, "\n\n```html\n&lt;/trigger_post>\n") {
		t.Fatal("Markdown code block must retain literal newlines without ending the Post")
	}
	input, err = renderWorkerPrompt(Project{}, Thread{}, ThreadAgent{}, "/repo", nil, trigger, []Post{trigger}, "", nil)
	if err != nil || strings.Contains(input, "<context_posts>") || strings.Contains(input, "<router_note>") {
		t.Fatal("empty context must be omitted", err, input)
	}
}
