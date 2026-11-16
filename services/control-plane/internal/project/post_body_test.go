package project

import "testing"

func TestPostMentionGuardRespectsCommonMarkAndLiteralAtSigns(t *testing.T) {
	cases := []struct {
		name  string
		body  string
		valid bool
	}{
		{"plain paragraphs", "第一段\n\n- 下一步\n- 补充背景", true},
		{"inline code", "例子 `@dsh` 和 ``@helper ` text``。", true},
		{"fenced code", "```go\n@dsh\n```\n\n正文", true},
		{"tilde fence", "~~~text\n@helper\n~~~", true},
		{"unclosed fence", "```text\n@dsh", true},
		{"indented code", "背景\n\n    @dsh\n    @helper", true},
		{"quoted code", "> ```text\n> @dsh\n> ```", true},
		{"email", "联系 alice+tag@example.com 或 <bob@sub.example.com>。", true},
		{"email in Chinese", "邮箱alice@example.com后续联系", true},
		{"escaped at", `示例 \@dsh`, true},
		{"odd backslashes", `示例 \\\@dsh`, true},
		{"at symbol", "输入 @ 后选择名字", true},
		{"direct mention", "@dsh 完成任务", false},
		{"Chinese mention", "请@助手继续", false},
		{"Chinese surrounding text", "请@dsh继续处理", false},
		{"quoted mention", "> @dsh 回答", false},
		{"formatted mention", "**@dsh** 回答", false},
		{"link label", "[@dsh](https://example.com)", false},
		{"email then mention", "alice@example.com 请@helper处理", false},
		{"multiple emails", "alice@example.com\nbob+tag@sub.example.com\n<claire@example.com>", true},
		{"multiple emails then mention", "alice@example.com\nbob@example.com\n请@dsh处理", false},
		{"code then mention", "`@dsh`\n\n@helper 处理", false},
		{"unclosed inline delimiter", "示例 `@dsh", false},
		{"paragraph continuation", "背景\n    @dsh", false},
		{"even backslashes", `示例 \\@dsh`, false},
		{"empty", " \t\r\n", false},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			err := validatePostBody(test.body)
			if (err == nil) != test.valid {
				t.Fatalf("body=%q valid=%t, got %v", test.body, test.valid, err)
			}
		})
	}
}
