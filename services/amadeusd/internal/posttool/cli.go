// Package posttool implements the activity-scoped local collaboration client.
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
	flags := flag.NewFlagSet("amadeusd post", flag.ContinueOnError)
	flags.SetOutput(stderr)
	id := flags.String("id", "", "Stable operation ID; retain it when retrying")
	body := flags.String("body", "", "Post body, or - to read UTF-8 text from stdin")
	if err := flags.Parse(args); err != nil {
		return fail(stdout, "invalid_argument", err.Error(), 1)
	}
	hasBody := false
	flags.Visit(func(f *flag.Flag) { hasBody = hasBody || f.Name == "body" })
	if strings.TrimSpace(*id) == "" || !hasBody || len(flags.Args()) != 0 {
		return fail(stdout, "invalid_argument", "usage: amadeusd post --id STABLE --body TEXT (or --body -)", 1)
	}
	if *body == "-" {
		data, err := io.ReadAll(io.LimitReader(stdin, (1<<20)+1))
		if err != nil || len(data) > 1<<20 {
			return fail(stdout, "invalid_argument", "post body could not be read or exceeds 1 MiB", 1)
		}
		*body = string(data)
	}
	invocation, failure := loadInvocation(getenv("AMADEUS_INVOCATION_FILE"))
	if failure != nil {
		return fail(stdout, failure.Code, failure.Message, 1)
	}
	input, _ := json.Marshal(Input{ID: strings.TrimSpace(*id), Body: *body})
	return send(ctx, invocation.Endpoint, invocation.Credential, input, stdout, 2<<20,
		"publication result is unconfirmed; retry with the same --id and body",
		"publication response is unconfirmed; retry with the same --id and body")
}

func RunReadThread(ctx context.Context, args []string, getenv func(string) string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("amadeusd read-thread", flag.ContinueOnError)
	flags.SetOutput(stderr)
	threadID := flags.String("thread-id", "", "Thread ID in this project")
	afterSequence := flags.Int64("after-sequence", 0, "Read posts after this sequence")
	if err := flags.Parse(args); err != nil {
		return fail(stdout, "invalid_argument", err.Error(), 1)
	}
	if strings.TrimSpace(*threadID) == "" || *afterSequence < 0 || len(flags.Args()) != 0 {
		return fail(stdout, "invalid_argument", "usage: amadeusd read-thread --thread-id ID [--after-sequence N]", 1)
	}
	invocation, failure := loadInvocation(getenv("AMADEUS_INVOCATION_FILE"))
	if failure != nil {
		return fail(stdout, failure.Code, failure.Message, 1)
	}
	endpoint := getenv("AMADEUS_THREAD_TOOL_ENDPOINT")
	if endpoint == "" {
		return fail(stdout, "invocation_unavailable", "current thread tool endpoint is unavailable", 1)
	}
	call := p.ThreadToolInput{Action: "read_thread", ThreadID: strings.TrimSpace(*threadID)}
	if *afterSequence != 0 {
		call.Params, _ = json.Marshal(struct {
			AfterSequence int64 `json:"afterSequence"`
		}{AfterSequence: *afterSequence})
	}
	input, _ := json.Marshal(call)
	return send(ctx, endpoint, invocation.Credential, input, stdout, 8<<20,
		"thread request could not be sent", "thread response could not be read")
}

func fail(stdout io.Writer, code, message string, exit int) int {
	json.NewEncoder(stdout).Encode(struct {
		Failure p.Failure `json:"failure"`
	}{p.Failure{Code: code, Message: message}})
	return exit
}

func loadInvocation(file string) (Invocation, *p.Failure) {
	data, err := os.ReadFile(file)
	if err != nil {
		return Invocation{}, &p.Failure{Code: "invocation_unavailable", Message: "current activity invocation is unavailable"}
	}
	var invocation Invocation
	if json.Unmarshal(data, &invocation) != nil || invocation.Endpoint == "" || invocation.Credential == "" {
		return Invocation{}, &p.Failure{Code: "invocation_unavailable", Message: "current activity invocation is invalid"}
	}
	return invocation, nil
}

func send(ctx context.Context, endpoint, credential string, input []byte, stdout io.Writer, responseLimit int64, transportError, responseError string) int {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(input))
	if err != nil {
		return fail(stdout, "invocation_unavailable", "current activity endpoint is invalid", 1)
	}
	request.Header.Set("Authorization", "Bearer "+credential)
	request.Header.Set("Content-Type", "application/json")
	client := &http.Client{Transport: &http.Transport{Proxy: nil}}
	defer client.CloseIdleConnections()
	response, err := client.Do(request)
	if err != nil {
		return fail(stdout, "result_unknown", transportError, 2)
	}
	defer response.Body.Close()
	result, err := io.ReadAll(io.LimitReader(response.Body, responseLimit+1))
	if err != nil || int64(len(result)) > responseLimit || !json.Valid(result) {
		return fail(stdout, "result_unknown", responseError, 2)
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
