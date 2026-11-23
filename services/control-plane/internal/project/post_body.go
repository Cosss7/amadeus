package project

import (
	"net/mail"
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
	return nil
}

func postMentions(body string) ([]string, error) {
	if err := validatePostBody(body); err != nil {
		return nil, err
	}
	source := []byte(body)
	emails := completeEmailRanges(source)
	root := goldmark.New().Parser().Parse(text.NewReader(source))
	mentions := []string{}
	err := ast.Walk(root, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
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
			end := mentionNameEnd(content, source, offset+1)
			if end > offset+1 {
				mentions = append(mentions, string(source[offset+1:end]))
				if len(mentions) > 1 {
					return ast.WalkStop, problem("invalid_argument", "首版每条 Post 最多提及一个对象，请移除多余提及")
				}
				offset = end - 1
			}
		}
		return ast.WalkContinue, nil
	})
	return mentions, err
}

// mentionNameEnd follows only source-contiguous text nodes. A formatting
// delimiter in between consumes source and creates a gap, so it cannot become
// part of the mentioned name even when the name character class allows '_'.
func mentionNameEnd(node ast.Node, source []byte, start int) int {
	current, ok := node.(*ast.Text)
	if !ok || start < current.Segment.Start || start > current.Segment.Stop {
		return start
	}
	end := start
	stop := current.Segment.Stop
	for {
		for end < stop {
			r, size := utf8.DecodeRune(source[end:])
			if !unicode.IsLetter(r) && !unicode.IsNumber(r) && r != '_' && r != '-' {
				return end
			}
			end += size
		}
		next, ok := current.NextSibling().(*ast.Text)
		if !ok || next.Segment.Start != end {
			return end
		}
		current, stop = next, next.Segment.Stop
	}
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

func completeEmailRanges(source []byte) [][]int {
	candidates := emailAddress.FindAllIndex(source, -1)
	emails := make([][]int, 0, len(candidates))
	for _, span := range candidates {
		// A token such as @dsh@helper is two mentions, not an email
		// starting inside the first mention's name (including Chinese names).
		if precededByMention(source, span[0]) || (span[1] < len(source) && source[span[1]] == '@') {
			continue
		}
		candidate := string(source[span[0]:span[1]])
		parsed, err := mail.ParseAddress(candidate)
		if err == nil && parsed.Address == candidate {
			emails = append(emails, span)
		}
	}
	return emails
}

func precededByMention(source []byte, offset int) bool {
	for offset > 0 {
		r, size := utf8.DecodeLastRune(source[:offset])
		if !unicode.IsLetter(r) && !unicode.IsNumber(r) && r != '_' && r != '-' {
			return r == '@' && !escapedAt(source, offset-size)
		}
		offset -= size
	}
	return false
}
