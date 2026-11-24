package collaboration

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/collaboration/project"
)

func TestJSONBodyHTTPValidation(t *testing.T) {
	_, server, _ := testAPI(t)
	const bodyLimit = 1 << 20
	const valid = `{"name":"Accepted","location":{"nodeId":"` + LocalNodeID + `","path":"/project","useExistingRepository":true}}`
	const mediaType = "application/json"
	largeObject := `{"name":"` + strings.Repeat("a", bodyLimit-len(`{"name":""}`)+1) + `"}`
	largeTail := io.MultiReader(strings.NewReader(valid), strings.NewReader(strings.Repeat(" ", bodyLimit-len(valid)+1)))
	exactLimit := valid + strings.Repeat(" ", bodyLimit-len(valid))

	tests := []struct {
		name        string
		contentType string
		body        io.Reader
		want        int
		errorCode   string
	}{
		{"missing media type", "", strings.NewReader(`{"name":"Missing"}`), http.StatusUnsupportedMediaType, "unsupported_media_type"},
		{"malformed media type", "application/json; charset", strings.NewReader(`{"name":"Malformed"}`), http.StatusUnsupportedMediaType, "unsupported_media_type"},
		{"wrong media type", "text/plain", strings.NewReader(`{"name":"Wrong"}`), http.StatusUnsupportedMediaType, "unsupported_media_type"},
		{"invalid JSON", mediaType, strings.NewReader(`{"name":}`), http.StatusBadRequest, "invalid_argument"},
		{"multiple values", mediaType, strings.NewReader(`{"name":"Multiple"} {}`), http.StatusBadRequest, "invalid_argument"},
		{"large object", mediaType, strings.NewReader(largeObject), http.StatusRequestEntityTooLarge, "content_too_large"},
		{"large trailing whitespace", mediaType, largeTail, http.StatusRequestEntityTooLarge, "content_too_large"},
		{"exact limit with media type parameter", "application/json; charset=utf-8", strings.NewReader(exactLimit), http.StatusCreated, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/api/projects", tt.body)
			if err != nil {
				t.Fatal(err)
			}
			if tt.contentType != "" {
				req.Header.Set("Content-Type", tt.contentType)
			}
			resp, err := server.Client().Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tt.want {
				detail, err := io.ReadAll(io.LimitReader(resp.Body, 512))
				if err != nil {
					t.Fatal(err)
				}
				t.Fatalf("status %d, want %d: %s", resp.StatusCode, tt.want, detail)
			}
			if tt.errorCode != "" {
				checkJSONBodyError(t, resp.Body, tt.errorCode)
			}
		})
	}
	var projects []project.Project
	call(t, server, http.MethodGet, "/api/projects", "", http.StatusOK, &projects)
	if len(projects) != 1 || projects[0].Name != "Accepted" {
		t.Fatalf("expected only the accepted request to create a project, got %d projects", len(projects))
	}
}

func TestJSONBodyReadTimeoutRejectsWrite(t *testing.T) {
	_, server, _ := testAPI(t)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	reader, writer := io.Pipe()
	defer reader.Close()
	defer writer.Close()
	// Keep the request open after the JSON object to exercise the deadline while waiting for EOF.
	body := io.MultiReader(strings.NewReader(`{"name":"Unfinished request"}`), reader)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL+"/api/projects", body)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("status %d, want %d", response.StatusCode, http.StatusRequestTimeout)
	}
	checkJSONBodyError(t, response.Body, "request_timeout")

	var projects []project.Project
	call(t, server, http.MethodGet, "/api/projects", "", http.StatusOK, &projects)
	if len(projects) != 0 {
		t.Fatalf("timed-out request created %d projects", len(projects))
	}
}

func TestJSONBodyStrictFields(t *testing.T) {
	_, server, _ := testAPI(t)
	var accepted project.Project
	call(t, server, http.MethodPost, "/api/projects", `{"name":"验收","location":{"nodeId":"`+LocalNodeID+`","path":"/project","useExistingRepository":true}}`, http.StatusCreated, &accepted)
	agent := `{"name":"Assistant","engineId":"dsh","nodeId":"` + LocalNodeID + `"`
	thread := `{"clientId":"first","title":"Discussion","projectId":"` + accepted.ID + `","body":"Hello"`
	tests := []struct {
		name string
		path string
		body string
	}{
		{"duplicate field", "/api/projects", `{"name":"First","name":"Second"}`},
		{"wrong field case", "/api/projects", `{"Name":"Project"}`},
		{"unknown field", "/api/projects", `{"name":"Project","extra":true}`},
		{"invalid UTF-8", "/api/projects", "{\"name\":\"\xff\"}"},
		{"null required field", "/api/projects", `{"name":null}`},
		{"missing required field", "/api/projects", `{}`},
		{"null optional location", "/api/projects", `{"name":"Project","location":null}`},
		{"wrong nested field case", "/api/projects", `{"name":"Project","location":{"nodeId":"` + LocalNodeID + `","Path":"/project"}}`},
		{"duplicate option keys", "/api/agents", agent + `,"options":{"maxTokens":1,"max\u0054okens":2}}`},
		{"null optional options", "/api/agents", agent + `,"options":null}`},
		{"null optional mention", "/api/threads", thread + `,"mention":null}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var response jsonBodyErrorEnvelope
			call(t, server, http.MethodPost, tt.path, tt.body, http.StatusBadRequest, &response)
			response.check(t, "invalid_argument")
		})
	}
	var projects []project.Project
	call(t, server, http.MethodGet, "/api/projects", "", http.StatusOK, &projects)
	if len(projects) != 1 || projects[0].ID != accepted.ID {
		t.Fatalf("expected only the accepted project, got %+v", projects)
	}
	var agents []project.RegisteredAgent
	call(t, server, http.MethodGet, "/api/agents", "", http.StatusOK, &agents)
	if len(agents) != 0 {
		t.Fatalf("rejected requests left %d Agent records", len(agents))
	}
	var threads []project.ThreadSummary
	call(t, server, http.MethodGet, "/api/threads", "", http.StatusOK, &threads)
	if len(threads) != 0 {
		t.Fatalf("rejected requests left %d Thread records", len(threads))
	}

	call(t, server, http.MethodPost, "/api/projects", `{"name":"Nested location","location":{"nodeId":"`+LocalNodeID+`","path":"/project","useExistingRepository":true}}`, http.StatusCreated, nil)
	call(t, server, http.MethodPost, "/api/agents", agent+`,"options":{"maxTokens":1}}`, http.StatusCreated, nil)
}

func checkJSONBodyError(t *testing.T, body io.Reader, code string) {
	t.Helper()
	var envelope jsonBodyErrorEnvelope
	if err := json.NewDecoder(body).Decode(&envelope); err != nil {
		t.Fatal(err)
	}
	envelope.check(t, code)
}

type jsonBodyErrorEnvelope struct {
	Error struct{ Code, Message string }
}

func (response jsonBodyErrorEnvelope) check(t *testing.T, code string) {
	t.Helper()
	if response.Error.Code != code || response.Error.Message == "" {
		t.Fatalf("expected JSON error %q with a message, got %+v", code, response.Error)
	}
}
