// Package posttool implements the activity-scoped local posting client.
package posttool

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"

	p "github.com/Cosss7/amadeus/packages/protocol"
)

type Invocation struct {
	Endpoint   string `json:"endpoint"`
	Credential string `json:"credential"`
}

type Input struct {
	ID   string `json:"id"`
	Body string `json:"body"`
}

// Run always emits one JSON decision or a temporary local error to stdout.
// Exit 2 means the same operation ID must be retained when trying again.
func Run(ctx context.Context, args []string, getenv func(string) string, stdin io.Reader, stdout, stderr io.Writer) int {
	fail := func(code, message string, exit int) int {
		json.NewEncoder(stdout).Encode(struct {
			Failure p.Failure `json:"failure"`
		}{p.Failure{Code: code, Message: message}})
		return exit
	}
	flags := flag.NewFlagSet("amadeusd post", flag.ContinueOnError)
	flags.SetOutput(stderr)
	id := flags.String("id", "", "Stable operation ID; retain it when retrying")
	body := flags.String("body", "", "Post body, or - to read UTF-8 text from stdin")
	if err := flags.Parse(args); err != nil {
		return fail("invalid_argument", err.Error(), 1)
	}
	hasBody := false
	flags.Visit(func(f *flag.Flag) { hasBody = hasBody || f.Name == "body" })
	if strings.TrimSpace(*id) == "" || !hasBody || len(flags.Args()) != 0 {
		return fail("invalid_argument", "usage: amadeusd post --id STABLE --body TEXT (or --body -)", 1)
	}
	if *body == "-" {
		data, err := io.ReadAll(io.LimitReader(stdin, (1<<20)+1))
		if err != nil || len(data) > 1<<20 {
			return fail("invalid_argument", "post body could not be read or exceeds 1 MiB", 1)
		}
		*body = string(data)
	}
	file := getenv("AMADEUS_INVOCATION_FILE")
	data, err := os.ReadFile(file)
	if err != nil {
		return fail("invocation_unavailable", "current activity invocation is unavailable", 1)
	}
	var invocation Invocation
	if json.Unmarshal(data, &invocation) != nil || invocation.Endpoint == "" || invocation.Credential == "" {
		return fail("invocation_unavailable", "current activity invocation is invalid", 1)
	}
	input, _ := json.Marshal(Input{ID: strings.TrimSpace(*id), Body: *body})
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, invocation.Endpoint, bytes.NewReader(input))
	if err != nil {
		return fail("invocation_unavailable", "current activity endpoint is invalid", 1)
	}
	request.Header.Set("Authorization", "Bearer "+invocation.Credential)
	request.Header.Set("Content-Type", "application/json")
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	response, err := client.Do(request)
	if err != nil {
		return fail("result_unknown", "publication result is unconfirmed; retry with the same --id and body", 2)
	}
	defer response.Body.Close()
	result, err := io.ReadAll(io.LimitReader(response.Body, (2<<20)+1))
	if err != nil || len(result) > 2<<20 || !json.Valid(result) {
		return fail("result_unknown", "publication response is unconfirmed; retry with the same --id and body", 2)
	}
	if _, err := fmt.Fprintln(stdout, string(bytes.TrimSpace(result))); err != nil {
		return 2
	}
	var decision struct {
		Failure *p.Failure `json:"failure"`
	}
	json.Unmarshal(result, &decision)
	if decision.Failure != nil {
		if decision.Failure.Code == "result_unknown" {
			return 2
		}
		return 1
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return 2
	}
	return 0
}
