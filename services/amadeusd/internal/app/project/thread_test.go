package project

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/Cosss7/amadeus/services/amadeusd/internal/localdb"
)

func threadProject(t *testing.T, s *projectFixture) Project {
	t.Helper()
	project, err := s.CreateProject(t.Context(), ProjectInput{Name: "Project A", Path: "/repo"})
	if err != nil {
		t.Fatal(err)
	}
	return project
}

func threadInput(project Project, clientID string) CreateThreadInput {
	return CreateThreadInput{ClientID: clientID, ProjectID: project.ID, Title: "持续协作", Body: "第一段\n\n- 一项要求\n\n```text\n@dsh is code\n```\n"}
}

func requireCode(t *testing.T, err error, code string) {
	t.Helper()
	var business *Error
	if !errors.As(err, &business) || business.Code != code {
		t.Fatalf("got %v, want %s", err, code)
	}
}

func TestThreadCreationAndPostingAreDurableAndIdempotent(t *testing.T) {
	ctx := t.Context()
	filename := filepath.Join(t.TempDir(), "thread.db")
	s := testStore(t, filename)
	project := threadProject(t, s)
	input := threadInput(project, "create-1")
	detail, err := s.CreateThread(ctx, input)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Thread.ProjectID != project.ID || detail.Thread.CreatorID != localHumanID || detail.Thread.Title != input.Title || detail.Project != project || len(detail.Posts) != 1 || detail.Posts[0].Body != input.Body || detail.Posts[0].Sequence != 1 || detail.Posts[0].Author != localHumanAuthor() {
		t.Fatal(detail)
	}
	again, err := s.CreateThread(ctx, input)
	if err != nil || !reflect.DeepEqual(detail, again) {
		t.Fatal("creation replay changed its result", again, err)
	}
	conflict := input
	conflict.Body = "different"
	_, err = s.CreateThread(ctx, conflict)
	requireCode(t, err, "conflict")
	// Creating a Thread does not reserve this ID in its ordinary posting scope.
	postInput := CreatePostInput{ClientID: input.ClientID, Body: "继续补充\n\n`@helper` 是示例。"}
	post, err := s.CreatePost(ctx, detail.Thread.ID, postInput)
	if err != nil || post.Sequence != 2 || post.Body != postInput.Body {
		t.Fatal(post, err)
	}
	replayed, err := s.CreatePost(ctx, detail.Thread.ID, postInput)
	if err != nil || replayed != post {
		t.Fatal("post replay created another result", replayed, err)
	}
	_, err = s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: postInput.ClientID, Body: "changed"})
	requireCode(t, err, "conflict")
	other, err := s.CreateThread(ctx, threadInput(project, "create-2"))
	if err != nil {
		t.Fatal(err)
	}
	crossThread, err := s.CreatePost(ctx, other.Thread.ID, postInput)
	if err != nil || crossThread.ID == post.ID || crossThread.Sequence != 2 {
		t.Fatal("posting identity escaped its Thread scope", crossThread, err)
	}
	sameBody, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "another-operation", Body: post.Body})
	if err != nil || sameBody.ID == post.ID || sameBody.Sequence != 3 {
		t.Fatal("distinct operation with equal body was deduplicated", sameBody, err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = testStore(t, filename)
	loaded, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || !reflect.DeepEqual(loaded.Posts, []Post{detail.Posts[0], post, sameBody}) {
		t.Fatal("history lost on restart", loaded, err)
	}
	replayed, err = s.CreatePost(ctx, detail.Thread.ID, postInput)
	if err != nil || replayed != post {
		t.Fatal("restart lost idempotency", replayed, err)
	}
	list, err := s.Threads(ctx)
	if err != nil || len(list) != 2 || list[0].ID != detail.Thread.ID || list[0].LastPost.ID != sameBody.ID || list[0].ProjectName != project.Name {
		t.Fatal("latest formal Post did not drive the list", list, err)
	}
}

func TestRejectedThreadAndPostDoNotReserveClientID(t *testing.T) {
	ctx := t.Context()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	valid := threadInput(project, "create")
	cases := []CreateThreadInput{
		{ClientID: "create", ProjectID: project.ID, Title: " \n", Body: "body"},
		{ClientID: "create", Title: "title", Body: "body"},
		{ClientID: "create", ProjectID: project.ID, Title: "title", Body: " \n"},
		{ClientID: "create", ProjectID: project.ID, Title: "title", Body: "处理", Mention: &MentionInput{Kind: "registered_agent"}},
		{ProjectID: project.ID, Title: "title", Body: "body"},
	}
	for _, input := range cases {
		_, err := s.CreateThread(ctx, input)
		requireCode(t, err, "invalid_argument")
	}
	unknown := valid
	unknown.ProjectID = "missing-project"
	_, err := s.CreateThread(ctx, unknown)
	requireCode(t, err, "not_found")
	list, err := s.Threads(ctx)
	if err != nil || len(list) != 0 {
		t.Fatal("rejected input left a Thread", list, err)
	}
	detail, err := s.CreateThread(ctx, valid)
	if err != nil {
		t.Fatal("rejected input reserved the creation ID", err)
	}
	for _, input := range []CreatePostInput{
		{ClientID: "post", Body: " "},
		{ClientID: "post", Body: "处理", Mention: &MentionInput{Kind: "registered_agent"}},
		{ClientID: "post", Body: "处理", Mention: &MentionInput{Kind: "user", ID: "fake"}},
	} {
		_, err := s.CreatePost(ctx, detail.Thread.ID, input)
		requireCode(t, err, "invalid_argument")
	}
	post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: "post", Body: "已修正"})
	if err != nil || post.Sequence != 2 {
		t.Fatal("rejected Post reserved the operation or sequence", post, err)
	}
	_, err = s.CreatePost(ctx, "missing-thread", CreatePostInput{ClientID: "post", Body: "body"})
	requireCode(t, err, "not_found")
	_, err = s.Thread(ctx, "missing-thread")
	requireCode(t, err, "not_found")
}

func TestFirstPostFailureRollsBackThreadAndAllowsRetry(t *testing.T) {
	ctx := t.Context()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	if _, err := s.db.Exec("create trigger reject_post before insert on post begin select raise(abort,'injected write failure'); end"); err != nil {
		t.Fatal(err)
	}
	input := threadInput(project, "retry")
	if _, err := s.CreateThread(ctx, input); err == nil {
		t.Fatal("injected Post failure was ignored")
	}
	for _, table := range []string{"thread", "post"} {
		var count int
		if err := s.db.QueryRow("select count(*) from " + table).Scan(&count); err != nil || count != 0 {
			t.Fatal("partial creation committed", table, count, err)
		}
	}
	if _, err := s.db.Exec("drop trigger reject_post"); err != nil {
		t.Fatal(err)
	}
	detail, err := s.CreateThread(ctx, input)
	if err != nil || len(detail.Posts) != 1 || detail.Posts[0].Sequence != 1 {
		t.Fatal("rolled back creation could not be retried", detail, err)
	}
}

func TestConcurrentPostsHaveOneDurableResultPerOperation(t *testing.T) {
	ctx := t.Context()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	detail, err := s.CreateThread(ctx, threadInput(project, "create"))
	if err != nil {
		t.Fatal(err)
	}
	const operations = 16
	var wg sync.WaitGroup
	results := make(chan Post, operations*2)
	failures := make(chan error, operations*2)
	for index := 0; index < operations; index++ {
		for replay := 0; replay < 2; replay++ {
			wg.Add(1)
			go func(index int) {
				defer wg.Done()
				post, err := s.CreatePost(ctx, detail.Thread.ID, CreatePostInput{ClientID: fmt.Sprint(index), Body: fmt.Sprintf("Post %d", index)})
				if err != nil {
					failures <- err
					return
				}
				results <- post
			}(index)
		}
	}
	wg.Wait()
	close(results)
	close(failures)
	for err := range failures {
		t.Fatal(err)
	}
	ids := map[string]string{}
	for post := range results {
		if prior, exists := ids[post.Body]; exists && prior != post.ID {
			t.Fatal("concurrent replay created multiple Posts", post)
		}
		ids[post.Body] = post.ID
	}
	loaded, err := s.Thread(ctx, detail.Thread.ID)
	if err != nil || len(loaded.Posts) != operations+1 || len(ids) != operations {
		t.Fatal(loaded, ids, err)
	}
	for index, post := range loaded.Posts {
		if post.Sequence != int64(index+1) {
			t.Fatal("publication sequence is not contiguous", loaded.Posts)
		}
	}
}

func TestConcurrentConflictingOperationsHaveOnlyOneWinner(t *testing.T) {
	ctx := t.Context()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	const callers = 8
	results := make(chan error, callers)
	var wg sync.WaitGroup
	for index := 0; index < callers; index++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			input := threadInput(project, "shared-create")
			input.Body = fmt.Sprintf("creation %d", index)
			_, err := s.CreateThread(ctx, input)
			results <- err
		}(index)
	}
	wg.Wait()
	close(results)
	winners := 0
	for err := range results {
		if err == nil {
			winners++
		} else {
			requireCode(t, err, "conflict")
		}
	}
	list, err := s.Threads(ctx)
	if err != nil || winners != 1 || len(list) != 1 {
		t.Fatal("conflicting creation duplicated a Thread", winners, list, err)
	}
	results = make(chan error, callers)
	for index := 0; index < callers; index++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			_, err := s.CreatePost(ctx, list[0].ID, CreatePostInput{ClientID: "shared-post", Body: fmt.Sprintf("posting %d", index)})
			results <- err
		}(index)
	}
	wg.Wait()
	close(results)
	winners = 0
	for err := range results {
		if err == nil {
			winners++
		} else {
			requireCode(t, err, "conflict")
		}
	}
	detail, err := s.Thread(ctx, list[0].ID)
	if err != nil || winners != 1 || len(detail.Posts) != 2 || detail.Posts[1].Sequence != 2 {
		t.Fatal("conflicting posting duplicated a Post", winners, detail, err)
	}
}

func TestThreadReadsDoNotWriteAndListTiesFollowPublicationOrder(t *testing.T) {
	ctx := t.Context()
	s := testStore(t, ":memory:")
	project := threadProject(t, s)
	first, err := s.CreateThread(ctx, threadInput(project, "first"))
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.CreateThread(ctx, threadInput(project, "second"))
	if err != nil {
		t.Fatal(err)
	}
	post, err := s.CreatePost(ctx, first.Thread.ID, CreatePostInput{ClientID: "newest", Body: strings.Repeat("协作", 100) + "\n\n最新内容"})
	if err != nil {
		t.Fatal(err)
	}
	// Equal wall-clock timestamps must not make list order unstable.
	if _, err := s.db.Exec(`update post set body=json_set(body,'$.createdAt','2026-11-16T01:02:03Z')`); err != nil {
		t.Fatal(err)
	}
	var before, after int64
	if err := s.db.QueryRow("select total_changes()").Scan(&before); err != nil {
		t.Fatal(err)
	}
	for index := 0; index < 3; index++ {
		list, err := s.Threads(ctx)
		if err != nil || len(list) != 2 || list[0].ID != first.Thread.ID || list[1].ID != second.Thread.ID || list[0].LastPost.ID != post.ID || len([]rune(list[0].LastPost.Excerpt)) != 121 {
			t.Fatal("list did not follow stable publication order or bound its excerpt", list, err)
		}
		if _, err := s.Thread(ctx, first.Thread.ID); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.db.QueryRow("select total_changes()").Scan(&after); err != nil || after != before {
		t.Fatal("reading history wrote business records", before, after, err)
	}
}

func TestPreviousSchemaIsRejectedWithoutMigration(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "previous.db")
	db, err := sql.Open("sqlite", filename)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("pragma application_id=1095584836; pragma user_version=1; create table previous(value text); insert into previous values('old')"); err != nil {
		t.Fatal(err)
	}
	db.Close()
	if s, err := localdb.Open(filename, InitSchema); err == nil {
		s.Close()
		t.Fatal("opened a previous configuration schema")
	}
	db, err = sql.Open("sqlite", filename)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var application, version, count int
	if err := db.QueryRow("pragma application_id").Scan(&application); err != nil || application != 0x414d4c44 {
		t.Fatal("old application ID was modified", application, err)
	}
	if err := db.QueryRow("pragma user_version").Scan(&version); err != nil || version != 1 {
		t.Fatal("old schema version was modified", version, err)
	}
	if err := db.QueryRow("select count(*) from sqlite_master where type='table'").Scan(&count); err != nil || count != 1 {
		t.Fatal("old schema was modified", count, err)
	}
	var value string
	if err := db.QueryRow("select value from previous").Scan(&value); err != nil || value != "old" {
		t.Fatal(value, err)
	}
}

func TestPreviousIdentitySchemasRequireNewDevelopmentDatabase(t *testing.T) {
	for _, schema := range []struct {
		name, setup, read, value string
	}{
		{
			name: "execution node",
			setup: `create table node_identity(id text primary key);
insert into node_identity values('local-node');`,
			read:  "select id from node_identity",
			value: "local-node",
		},
		{
			name: "local identity",
			setup: `create table local_identity(id text primary key not null, display_name text not null);
insert into local_identity values('local-user', '你');`,
			read:  "select display_name from local_identity where id='local-user'",
			value: "你",
		},
	} {
		t.Run(schema.name, func(t *testing.T) {
			filename := filepath.Join(t.TempDir(), "previous.db")
			old, err := localdb.Open(filename, func(tx *sql.Tx) error {
				_, err := tx.Exec(schema.setup)
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := old.Close(); err != nil {
				t.Fatal(err)
			}
			store, err := localdb.Open(filename, InitSchema)
			if err == nil {
				store.Close()
				t.Fatal("opened a previous development schema")
			}
			if !strings.Contains(err.Error(), "use a new database path") {
				t.Fatal(err)
			}
			old, err = localdb.Open(filename)
			if err != nil {
				t.Fatal(err)
			}
			defer old.Close()
			var value string
			if err := old.DB.QueryRow(schema.read).Scan(&value); err != nil || value != schema.value {
				t.Fatal("previous identity was changed", value, err)
			}
			var count int
			if err := old.DB.QueryRow("select count(*) from sqlite_master where type='table'").Scan(&count); err != nil || count != 1 {
				t.Fatal("previous schema was changed", count, err)
			}
		})
	}
}

func TestPreviousFactSchemaRequiresNewDevelopmentDatabase(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "previous.db")
	old, err := localdb.Open(filename, func(tx *sql.Tx) error {
		_, err := tx.Exec(`create table execution_fact(fact_key text primary key,node_id text not null,body text not null);
insert into execution_fact values('fact','node','original body');`)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := localdb.Open(filename, InitSchema)
	if err == nil {
		store.Close()
		t.Fatal("opened a previous fact schema")
	}
	if !strings.Contains(err.Error(), "use a new database path") {
		t.Fatal(err)
	}
	old, err = localdb.Open(filename)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	var body string
	if err := old.DB.QueryRow("select body from execution_fact where fact_key='fact'").Scan(&body); err != nil || body != "original body" {
		t.Fatal("previous execution fact was changed", body, err)
	}
}

func TestPreviousParticipantSchemaRequiresNewDevelopmentDatabase(t *testing.T) {
	filename := filepath.Join(t.TempDir(), "previous.db")
	old, err := localdb.Open(filename, func(tx *sql.Tx) error {
		_, err := tx.Exec(`create table participant(id text primary key,body text not null);
create table work(id text primary key,participant_id text not null references participant(id));
insert into participant values('participant-old','original body');
insert into work values('work-old','participant-old');`)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	store, err := localdb.Open(filename, InitSchema)
	if err == nil {
		store.Close()
		t.Fatal("opened a database with the previous participant schema")
	}
	if !strings.Contains(err.Error(), "use a new database path") {
		t.Fatal(err)
	}
	old, err = localdb.Open(filename)
	if err != nil {
		t.Fatal(err)
	}
	defer old.Close()
	var body string
	if err := old.DB.QueryRow(`select participant.body from work
join participant on participant.id=work.participant_id where work.id='work-old'`).Scan(&body); err != nil || body != "original body" {
		t.Fatal("previous participant binding was changed", body, err)
	}
	var newTableExists bool
	if err := old.DB.QueryRow("select exists(select 1 from sqlite_master where type='table' and name='thread_agent')").Scan(&newTableExists); err != nil || newTableExists {
		t.Fatal("schema initialization changed the previous database", newTableExists, err)
	}
}

func TestThreadModelUsesExpectedJSONFields(t *testing.T) {
	s := testStore(t, ":memory:")
	detail, err := s.CreateThread(t.Context(), threadInput(threadProject(t, s), "create"))
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(detail)
	if err != nil {
		t.Fatal(err)
	}
	var actual map[string]any
	if err := json.Unmarshal(encoded, &actual); err != nil {
		t.Fatal(err)
	}
	if len(actual) != 4 || actual["thread"] == nil || actual["project"] == nil || actual["posts"] == nil || actual["threadAgents"] == nil {
		t.Fatal(string(encoded))
	}
	post := actual["posts"].([]any)[0].(map[string]any)
	if len(post) != 6 || post["threadId"] != detail.Thread.ID || post["sequence"] != float64(1) || post["author"].(map[string]any)["name"] != "你" {
		t.Fatal(string(encoded))
	}
	registered := registerTestAgent(t, s, "helper", "")
	invitation, err := s.CreatePost(t.Context(), detail.Thread.ID, CreatePostInput{
		ClientID: "invite", Body: "开始工作", Mention: &MentionInput{Kind: "registered_agent", ID: registered.ID},
	})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err = json.Marshal(invitation)
	if err != nil {
		t.Fatal(err)
	}
	var response struct {
		Work struct {
			ThreadAgentID   string `json:"threadAgentId"`
			ThreadAgentName string `json:"threadAgentName"`
		} `json:"work"`
	}
	if err := json.Unmarshal(encoded, &response); err != nil || !strings.HasPrefix(response.Work.ThreadAgentID, "thread_agent-") || response.Work.ThreadAgentName != "helper-anna" {
		t.Fatal(string(encoded), err)
	}
	detail, err = s.Thread(t.Context(), detail.Thread.ID)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err = json.Marshal(detail)
	if err != nil {
		t.Fatal(err)
	}
	actual = nil
	if err := json.Unmarshal(encoded, &actual); err != nil || len(actual) != 5 || actual["workspace"] == nil {
		t.Fatal(string(encoded), err)
	}
}
