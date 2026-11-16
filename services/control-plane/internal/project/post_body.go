package project

import (
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
)

var emailAddress = regexp.MustCompile("[A-Za-z0-9][A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]*@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?")

func validatePostBody(body string) error {
	if strings.TrimSpace(body) == "" || !utf8.ValidString(body) {
		return problem("invalid_argument", "Post 正文不能为空")
	}
	source := []byte(body)
	emails := emailAddress.FindAllIndex(source, -1)
	root := goldmark.New().Parser().Parse(text.NewReader(source))
	return ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch node.Kind() {
		case ast.KindCodeSpan, ast.KindCodeBlock, ast.KindFencedCodeBlock:
			return ast.WalkSkipChildren, nil
		}
		content, ok := node.(*ast.Text)
		if !ok {
			return ast.WalkContinue, nil
		}
		for offset := content.Segment.Start; offset < content.Segment.Stop; offset++ {
			if source[offset] != '@' || escapedAt(source, offset) || emailAt(emails, offset) {
				continue
			}
			next, _ := utf8.DecodeRune(source[offset+1:])
			if unicode.IsLetter(next) || unicode.IsNumber(next) || next == '_' || next == '-' {
				return ast.WalkStop, problem("invalid_argument", "暂时无法邀请 Agent，请先移除正文中的提及")
			}
		}
		return ast.WalkContinue, nil
	})
}

func escapedAt(source []byte, offset int) bool {
	backslashes := 0
	for offset > 0 && source[offset-1] == '\\' {
		backslashes++
		offset--
	}
	return backslashes%2 != 0
}

func emailAt(emails [][]int, offset int) bool {
	index := sort.Search(len(emails), func(index int) bool { return emails[index][1] > offset })
	return index < len(emails) && emails[index][0] <= offset
}
