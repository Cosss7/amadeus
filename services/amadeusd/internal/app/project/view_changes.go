package project

import (
	"context"
	"database/sql"
)

// ViewChanges identifies the browser snapshots affected by a committed transaction.
type ViewChanges struct {
	State     bool
	Threads   bool
	ThreadIDs map[string]struct{}
}

func (changes ViewChanges) empty() bool {
	return !changes.State && !changes.Threads && len(changes.ThreadIDs) == 0
}

// The transaction consumes this table before committing. Trigger effects follow
// the same transaction and savepoint rollbacks as the records they describe.
// The triggers track the inputs of Directory, Threads, and threadDetail.
const viewChangeSchema = `
create table if not exists view_change (
 scope text not null, id text not null default '', primary key(scope,id)) without rowid;

create trigger if not exists view_change_project after insert on project begin
 insert into view_change(scope) values('state') on conflict do nothing;
end;
create trigger if not exists view_change_agent after insert on registered_agent begin
 insert into view_change(scope) values('state') on conflict do nothing;
end;
create trigger if not exists view_change_router_agent_added after insert on router_agent begin
 insert into view_change(scope) values('state') on conflict do nothing;
end;
create trigger if not exists view_change_router_agent_changed after update on router_agent
when old.body is not new.body or old.node_id is not new.node_id begin
 insert into view_change(scope) values('state') on conflict do nothing;
end;
create trigger if not exists view_change_directory after insert on project_directory begin
 insert into view_change(scope) values('state') on conflict do nothing;
end;
create trigger if not exists view_change_directory_link after update of command_id on project_directory
when old.command_id is not new.command_id begin
 insert into view_change(scope) values('state') on conflict do nothing;
end;
create trigger if not exists view_change_directory_attempt after update of body on project_directory_attempt
when old.body is not new.body begin
 insert into view_change(scope) select 'state' from project_directory where command_id=new.command_id
 on conflict do nothing;
 insert into view_change(scope,id) select 'thread',thread_id from workspace
 where location_command_id=new.command_id
   and json_extract(old.body,'$.failure') is not json_extract(new.body,'$.failure')
 on conflict do nothing;
end;

create trigger if not exists view_change_post after insert on post begin
 insert into view_change(scope,id) values('threads',''),('thread',new.thread_id) on conflict do nothing;
end;
create trigger if not exists view_change_post_revision after insert on post_revision begin
 insert into view_change(scope,id) values('threads','') on conflict do nothing;
 insert into view_change(scope,id) select 'thread',thread_id from post where id=new.post_id on conflict do nothing;
end;
create trigger if not exists view_change_thread after update of body on thread
when old.body is not new.body begin
 insert into view_change(scope,id) values('threads',''),('thread',new.id) on conflict do nothing;
end;
create trigger if not exists view_change_question_added after insert on pending_question begin
 insert into view_change(scope,id) values('threads',''),('thread',new.thread_id) on conflict do nothing;
end;
create trigger if not exists view_change_question_removed after delete on pending_question begin
 insert into view_change(scope,id) values('threads',''),('thread',old.thread_id) on conflict do nothing;
end;
create trigger if not exists view_change_work after update of body on work
when new.post_id is not null and old.body is not new.body begin
 insert into view_change(scope,id) values('thread',new.thread_id) on conflict do nothing;
end;
create trigger if not exists view_change_workspace after update of body, location_command_id on workspace
when old.body is not new.body or old.location_command_id is not new.location_command_id begin
 insert into view_change(scope,id) values('thread',new.thread_id) on conflict do nothing;
end;
create trigger if not exists view_change_run after update of node_held, thread_held on execution_run
when (old.node_held or old.thread_held) is not (new.node_held or new.thread_held)
 and exists(select 1 from work where id=new.work_id and post_id is not null) begin
 insert into view_change(scope,id) values('thread',new.thread_id) on conflict do nothing;
end;
`

func takeViewChanges(ctx context.Context, tx *sql.Tx) (ViewChanges, error) {
	var changes ViewChanges
	rows, err := tx.QueryContext(ctx, "select scope,id from view_change")
	if err != nil {
		return changes, err
	}
	defer rows.Close()
	for rows.Next() {
		var scope, id string
		if err := rows.Scan(&scope, &id); err != nil {
			return changes, err
		}
		switch scope {
		case "state":
			changes.State = true
		case "threads":
			changes.Threads = true
		case "thread":
			if changes.ThreadIDs == nil {
				changes.ThreadIDs = make(map[string]struct{})
			}
			changes.ThreadIDs[id] = struct{}{}
		}
	}
	if err := rows.Err(); err != nil || changes.empty() {
		return changes, err
	}
	_, err = tx.ExecContext(ctx, "delete from view_change")
	return changes, err
}
