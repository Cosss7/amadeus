package codex

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"

	backend "github.com/Cosss7/amadeus/services/amadeusd/internal/adapter/internal/driver"
)

// DiscoverRegistration reads a directory snapshot before the registry is served.
// A lookup failure leaves the executable available and the fields editable.
func (d *Driver) DiscoverRegistration(ctx context.Context) (err error) {
	app, err := launch(d.command("", nil), backend.SessionInfo{})
	if err != nil {
		return err
	}
	defer func() {
		app.stdin.Close()
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, stopErr := app.scope.Stop(cleanup)
		app.stdout.Close()
		app.stderr.Close()
		err = errors.Join(err, stopErr)
	}()
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	rpc := newRPC(app.stdin, app.stdout, app.stderr, func(string, json.RawMessage) {}, nil)
	if err := rpc.initialize(ctx, false); err != nil {
		return err
	}
	choices, err := readModels(ctx, rpc)
	if err == nil {
		d.registration = choices
	}
	return err
}

func readModels(ctx context.Context, rpc *rpc) (backend.RegistrationChoices, error) {
	seenModels := make(map[string]bool)
	seenCursors := make(map[string]bool)
	choices := backend.RegistrationChoices{}
	var catalogDefault string
	params := map[string]any{"limit": 100, "includeHidden": false}
	for {
		var page struct {
			Data []struct {
				Model     string `json:"model"`
				Hidden    bool   `json:"hidden"`
				IsDefault bool   `json:"isDefault"`
				Efforts   []struct {
					Value string `json:"reasoningEffort"`
				} `json:"supportedReasoningEfforts"`
			} `json:"data"`
			NextCursor string `json:"nextCursor"`
		}
		if _, err := rpc.call(ctx, "model/list", params, &page, nil); err != nil {
			return backend.RegistrationChoices{}, err
		}
		for _, model := range page.Data {
			if model.Hidden || model.Model == "" || seenModels[model.Model] {
				continue
			}
			seenModels[model.Model] = true
			if model.IsDefault && catalogDefault == "" {
				catalogDefault = model.Model
			}
			entry := backend.Model{ID: model.Model, ReasoningEfforts: []string{}}
			for _, effort := range model.Efforts {
				if effort.Value != "" && !slices.Contains(entry.ReasoningEfforts, effort.Value) {
					entry.ReasoningEfforts = append(entry.ReasoningEfforts, effort.Value)
				}
			}
			choices.Models = append(choices.Models, entry)
		}
		if page.NextCursor == "" {
			break
		}
		if seenCursors[page.NextCursor] {
			return backend.RegistrationChoices{}, errors.New("Codex model/list repeated a pagination cursor")
		}
		seenCursors[page.NextCursor] = true
		params["cursor"] = page.NextCursor
	}
	var settings struct {
		Config struct {
			Model string `json:"model"`
		} `json:"config"`
	}
	if _, err := rpc.call(ctx, "config/read", map[string]any{}, &settings, nil); err == nil {
		choices.DefaultModel = strings.TrimSpace(settings.Config.Model)
		if choices.DefaultModel == "" {
			choices.DefaultModel = catalogDefault
			if choices.DefaultModel == "" && len(choices.Models) > 0 {
				choices.DefaultModel = choices.Models[0].ID
			}
		}
	}
	return choices, nil
}
