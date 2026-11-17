package project

import (
	"context"
	"reflect"
	"testing"
)

func TestPostMentionsRespectCommonMarkAndFullNames(t *testing.T) {
	cases := []struct {
		name     string
		body     string
		mentions []string
		invalid  bool
	}{
		{name: "plain paragraphs", body: "第一段\n\n- 下一步\n- 补充背景"},
		{name: "inline code", body: "正文 `@dsh`"},
		{name: "fenced code", body: "```go\n@dsh\n```"},
		{name: "unclosed fence", body: "```go\n@dsh"},
		{name: "indented code", body: "背景\n\n    @dsh\n    @helper"},
		{name: "quoted code", body: "> ```text\n> @dsh\n> ```"},
		{name: "email", body: "联系 alice+tag@example.com 或 <bob@sub.example.com>。"},
		{name: "email in Chinese", body: "邮箱alice@example.com后续联系"},
		{name: "escaped at before email", body: `\@alice@example.com`},
		{name: "formatted email", body: "**alice@example.com**"},
		{name: "email punctuation then mention", body: "alice@example.com，@dsh 处理", mentions: []string{"dsh"}},
		{name: "email period then mention", body: "alice@example.com.@dsh 处理", mentions: []string{"dsh"}},
		{name: "escaped at", body: `示例 \@dsh`},
		{name: "odd backslashes", body: `示例 \\\@dsh`},
		{name: "at symbol", body: "输入 @ 后选择名字"},
		{name: "direct mention", body: "@dsh 完成任务", mentions: []string{"dsh"}},
		{name: "Chinese boundary", body: "请@dsh，继续。", mentions: []string{"dsh"}},
		{name: "full Chinese name", body: "请@助手_2-anna 继续", mentions: []string{"助手_2-anna"}},
		{name: "full name not prefix", body: "@dsh-anna-extra 继续", mentions: []string{"dsh-anna-extra"}},
		{name: "quoted mention", body: "> @dsh 回答", mentions: []string{"dsh"}},
		{name: "formatted mention", body: "**@dsh** 回答", mentions: []string{"dsh"}},
		{name: "underscore emphasis mention", body: "_@dsh_ 回答", mentions: []string{"dsh"}},
		{name: "strong underscore emphasis mention", body: "__@dsh__ 回答", mentions: []string{"dsh"}},
		{name: "underscore name inside emphasis", body: "_@助手_2-anna_ 继续", mentions: []string{"助手_2-anna"}},
		{name: "literal underscore after emphasis stays outside", body: "_@dsh__ 处理", mentions: []string{"dsh"}},
		{name: "link label", body: "[@dsh](https://example.com)", mentions: []string{"dsh"}},
		{name: "multiple emails then mention", body: "alice@example.com bob@sub.example.com 请@helper 处理", mentions: []string{"helper"}},
		{name: "code then mention", body: "`@dsh`\n\n@helper 处理", mentions: []string{"helper"}},
		{name: "unclosed inline delimiter", body: "示例 `@dsh", mentions: []string{"dsh"}},
		{name: "paragraph continuation", body: "背景\n    @dsh", mentions: []string{"dsh"}},
		{name: "even backslashes", body: `示例 \\@dsh`, mentions: []string{"dsh"}},
		{name: "two targets", body: "@dsh @helper", invalid: true},
		{name: "repeated target", body: "@dsh @dsh", invalid: true},
		{name: "adjacent targets", body: "@dsh@helper", invalid: true},
		{name: "dot adjacent targets", body: "@dsh.@helper", invalid: true},
		{name: "hyphen adjacent targets", body: "@dsh-@helper", invalid: true},
		{name: "dot adjacent duplicate", body: "@dsh.@dsh", invalid: true},
		{name: "adjacent repeated targets", body: "@dsh@dsh@dsh", invalid: true},
		{name: "adjacent duplicate target", body: "@dsh@dsh", invalid: true},
		{name: "adjacent Chinese targets", body: "@助手2@dsh", invalid: true},
		{name: "Chinese repeated target", body: "@助手，@助手", invalid: true},
		{name: "empty", body: " \t\r\n", invalid: true},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			mentions, err := postMentions(test.body)
			if (err != nil) != test.invalid {
				t.Fatalf("body=%q got %v", test.body, err)
			}
			if !test.invalid {
				if test.mentions == nil {
					test.mentions = []string{}
				}
				if !reflect.DeepEqual(mentions, test.mentions) {
					t.Fatalf("got %v, want %v", mentions, test.mentions)
				}
			}
		})
	}
}

func TestFormattedUnderscoreMentionTargetsVisibleName(t *testing.T) {
	ctx := context.Background()
	s := testStore(t, ":memory:")
	intended := registerThreadAgent(t, s, "dsh", "")
	other := registerThreadAgent(t, s, "dsh_", "")
	project := threadProject(t, s)
	detail, err := s.CreateThread(ctx, CreateThreadInput{ClientID: "formatted-underscore", ProjectID: project.ID, Title: "格式提及", Body: "_@dsh_ 处理"})
	if err != nil {
		t.Fatal(err)
	}
	post := detail.Posts[0]
	if post.Mention == nil || post.Mention.ID != intended.ID || post.Work == nil || post.Work.ParticipantID == "" {
		t.Fatalf("visible @dsh invited the wrong target: post=%+v intended=%s other=%s", post, intended.ID, other.ID)
	}
}
