package project

import (
	"encoding/json"
	"encoding/xml"
	"strings"
)

const readThreadInstructions = "需要读取其他发言时，运行 AMADEUS_POST_COMMAND 指向的程序，参数为 read-thread --thread-id THREAD_ID，可以读取同项目中指定 Thread 的讨论。若返回 nextAfterSequence，使用 --after-sequence 接着读取。"

type workerPromptPost struct {
	ID            string `xml:"id,attr"`
	Author        string `xml:"author,attr"`
	AuthorKind    string `xml:"author_kind,attr"`
	EditedBy      string `xml:"edited_by,attr,omitempty"`
	EditedByKind  string `xml:"edited_by_kind,attr,omitempty"`
	ReplyToPostID string `xml:"reply_to_post_id,attr,omitempty"`
	Body          string `xml:",innerxml"`
}

// Escape XML text without changing Markdown newlines, indentation or quotes.
var promptXMLText = strings.NewReplacer("&", "&amp;", "<", "&lt;", "]]>", "]]&gt;", "\r", "&#xD;")

func renderWorkerPrompt(project Project, thread Thread, threadAgent ThreadAgent, cwd string, targets []Mention, trigger Post, posts []Post, routerNote string, publicationError *feedbackInput) (string, error) {
	// Thread ID identifies the discussion once for both the work and its Posts.
	metadata, err := json.Marshal(struct {
		Project          Project        `json:"project"`
		WorkingDirectory string         `json:"workingDirectory"`
		Thread           Thread         `json:"thread"`
		ThreadAgent      Mention        `json:"threadAgent"`
		MentionTargets   []Mention      `json:"mentionTargets"`
		PublicationError *feedbackInput `json:"publicationError,omitempty"`
	}{project, cwd, thread, Mention{Kind: "thread_agent", ID: threadAgent.ID, Name: threadAgent.Name}, targets, publicationError})
	if err != nil {
		return "", err
	}

	var input strings.Builder
	input.WriteString("请处理触发帖中的交办。选入的 Post 和 Christina 的说明供参考。\n\n")
	input.WriteString(readThreadInstructions + "\n\n")
	input.WriteString(agentPostInstructions + "\n\n")
	input.WriteString("<execution_context>\n")
	input.Write(metadata)
	input.WriteString("\n</execution_context>\n\n")

	writePost := func(tag string, post Post) error {
		block := workerPromptPost{
			ID: post.ID, Author: post.Author.Name, AuthorKind: post.Author.Kind, ReplyToPostID: post.ReplyToPostID,
			Body: "\n" + promptXMLText.Replace(post.Body) + "\n",
		}
		if post.EditedBy != nil {
			block.EditedBy = post.EditedBy.Name
			block.EditedByKind = post.EditedBy.Kind
		}
		return xml.NewEncoder(&input).EncodeElement(block, xml.StartElement{Name: xml.Name{Local: tag}})
	}
	if err := writePost("trigger_post", trigger); err != nil {
		return "", err
	}
	hasContext := false
	for _, post := range posts {
		if post.ID == trigger.ID {
			continue
		}
		if !hasContext {
			input.WriteString("\n\n<context_posts>\n")
			hasContext = true
		}
		if err := writePost("post", post); err != nil {
			return "", err
		}
		input.WriteByte('\n')
	}
	if hasContext {
		input.WriteString("</context_posts>")
	}
	if routerNote != "" {
		input.WriteString("\n\n<router_note>\n")
		input.WriteString(promptXMLText.Replace(routerNote))
		input.WriteString("\n</router_note>")
	}
	return input.String(), nil
}
