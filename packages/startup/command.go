package startup

import (
	"fmt"

	"gopkg.in/yaml.v3"
)

// Command is a launch argument list. Every position must contain a string.
type Command []string

func (command *Command) UnmarshalYAML(node *yaml.Node) error {
	if node.Kind == yaml.SequenceNode {
		for _, argument := range node.Content {
			if argument.ShortTag() != "!!str" {
				return &yaml.TypeError{Errors: []string{fmt.Sprintf("line %d: command arguments require strings", argument.Line)}}
			}
		}
	}
	return node.Decode((*[]string)(command))
}
