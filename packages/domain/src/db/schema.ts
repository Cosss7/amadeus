/**
 * Normalized SQLite schema for Amadeus.
 *
 * Application ID: 0x414D4442 ("AMDB")
 * User version: 1
 */
export const AMADEUS_DB_APPLICATION_ID = 0x414d4442;
export const AMADEUS_DB_SCHEMA_VERSION = 1;

export const AMADEUS_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS project_directory_bindings (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    requested_path TEXT NOT NULL,
    resolved_path TEXT,
    is_git INTEGER CHECK(is_git IN (0, 1)),
    state TEXT NOT NULL CHECK(state IN ('queued', 'preparing', 'ready', 'failed')),
    failure_code TEXT,
    failure_message TEXT,
    is_current INTEGER NOT NULL DEFAULT 0 CHECK(is_current IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS project_directory_bindings_current
    ON project_directory_bindings(project_id)
    WHERE is_current = 1`,

  `CREATE INDEX IF NOT EXISTS project_directory_bindings_project_idx
    ON project_directory_bindings(project_id, created_at)`,

  `CREATE TABLE IF NOT EXISTS project_directory_ownership (
    resolved_path TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    created_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS project_directory_ownership_project_idx
    ON project_directory_ownership(project_id)`,

  `CREATE TABLE IF NOT EXISTS registered_agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    driver_id TEXT NOT NULL,
    model TEXT,
    options_json TEXT,
    created_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS router_agent_config (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    driver_id TEXT NOT NULL,
    model TEXT,
    options_json TEXT,
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    client_id TEXT UNIQUE,
    creation_fingerprint TEXT,
    title TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    closed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS threads_project_idx
    ON threads(project_id, updated_at)`,

  `CREATE TABLE IF NOT EXISTS posts (
    publication_order INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    sequence INTEGER NOT NULL CHECK(sequence >= 1),
    author_kind TEXT NOT NULL CHECK(author_kind IN ('user', 'agent')),
    author_id TEXT NOT NULL,
    author_name TEXT NOT NULL,
    client_id TEXT,
    initial_body TEXT NOT NULL,
    current_body TEXT NOT NULL,
    mention_kind TEXT CHECK(mention_kind IN ('registered_agent', 'thread_agent', 'router_agent', 'user')),
    mention_id TEXT,
    mention_name TEXT,
    reply_to_post_id TEXT REFERENCES posts(id),
    edited_at TEXT,
    edited_by_kind TEXT CHECK(edited_by_kind IN ('user', 'agent')),
    edited_by_id TEXT,
    edited_by_name TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(thread_id, id),
    UNIQUE(thread_id, sequence),
    UNIQUE(thread_id, author_kind, author_id, client_id),
    FOREIGN KEY(thread_id, reply_to_post_id) REFERENCES posts(thread_id, id)
  )`,

  `CREATE INDEX IF NOT EXISTS posts_thread_sequence_idx
    ON posts(thread_id, sequence)`,

  `CREATE TABLE IF NOT EXISTS post_revisions (
    revision_order INTEGER PRIMARY KEY AUTOINCREMENT,
    post_id TEXT NOT NULL REFERENCES posts(id),
    revision_number INTEGER NOT NULL CHECK(revision_number >= 1),
    body TEXT NOT NULL,
    editor_kind TEXT NOT NULL CHECK(editor_kind IN ('user', 'agent')),
    editor_id TEXT NOT NULL,
    editor_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(post_id, revision_number)
  )`,

  `CREATE TABLE IF NOT EXISTS pending_questions (
    post_id TEXT PRIMARY KEY REFERENCES posts(id),
    thread_id TEXT NOT NULL REFERENCES threads(id),
    created_at TEXT NOT NULL,
    FOREIGN KEY(thread_id, post_id) REFERENCES posts(thread_id, id)
  )`,

  `CREATE INDEX IF NOT EXISTS pending_questions_thread_idx
    ON pending_questions(thread_id, created_at)`,

  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('worker', 'router')),
    project_id TEXT NOT NULL REFERENCES projects(id),
    thread_id TEXT REFERENCES threads(id),
    registered_agent_id TEXT REFERENCES registered_agents(id),
    driver_id TEXT NOT NULL,
    config_json TEXT NOT NULL,
    native_session_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK(
      (kind = 'worker' AND thread_id IS NOT NULL AND registered_agent_id IS NOT NULL)
      OR
      (kind = 'router' AND thread_id IS NULL AND registered_agent_id IS NULL)
    )
  )`,

  `CREATE INDEX IF NOT EXISTS sessions_project_kind_idx
    ON sessions(project_id, kind)`,

  `CREATE INDEX IF NOT EXISTS sessions_thread_idx
    ON sessions(thread_id)
    WHERE thread_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS router_project_sessions (
    project_id TEXT PRIMARY KEY REFERENCES projects(id),
    session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
    updated_at TEXT NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS thread_agents (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    registered_agent_id TEXT NOT NULL REFERENCES registered_agents(id),
    name TEXT NOT NULL,
    session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id),
    created_at TEXT NOT NULL,
    UNIQUE(thread_id, id),
    UNIQUE(thread_id, name)
  )`,

  `CREATE TABLE IF NOT EXISTS thread_workspaces (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE REFERENCES threads(id),
    project_id TEXT NOT NULL REFERENCES projects(id),
    directory_binding_id TEXT REFERENCES project_directory_bindings(id),
    command_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('queued', 'preparing', 'ready', 'failed')),
    kind TEXT CHECK(kind IN ('git_worktree', 'directory')),
    cwd TEXT,
    base_commit TEXT,
    failure_code TEXT,
    failure_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(thread_id, id)
  )`,

  `CREATE TABLE IF NOT EXISTS works (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id),
    post_id TEXT NOT NULL REFERENCES posts(id),
    kind TEXT NOT NULL CHECK(kind IN ('worker', 'router', 'worker_preparation')),
    thread_agent_id TEXT REFERENCES thread_agents(id),
    session_id TEXT NOT NULL REFERENCES sessions(id),
    sequence INTEGER NOT NULL CHECK(sequence >= 1),
    state TEXT NOT NULL CHECK(state IN ('queued', 'running', 'correcting', 'stopping', 'completed', 'failed', 'interrupted', 'cancelled')),
    stop_requested_at TEXT,
    diagnostic_phase TEXT CHECK(diagnostic_phase IN ('prepare', 'submit', 'observe', 'cleanup', 'stop', 'publish', 'execute')),
    diagnostic_message TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK(
      (kind = 'worker' AND thread_agent_id IS NOT NULL)
      OR
      (kind IN ('router', 'worker_preparation') AND thread_agent_id IS NULL)
    ),
    UNIQUE(thread_id, id),
    UNIQUE(post_id, kind),
    UNIQUE(session_id, sequence),
    FOREIGN KEY(thread_id, post_id) REFERENCES posts(thread_id, id),
    FOREIGN KEY(thread_id, thread_agent_id) REFERENCES thread_agents(thread_id, id)
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS works_primary_post_unique
    ON works(post_id)
    WHERE kind IN ('worker', 'router')`,

  `CREATE INDEX IF NOT EXISTS works_thread_sequence_idx
    ON works(thread_id, sequence)`,

  `CREATE TABLE IF NOT EXISTS worker_initial_contexts (
    work_id TEXT PRIMARY KEY REFERENCES works(id),
    preparation_work_id TEXT UNIQUE REFERENCES works(id),
    deadline_at TEXT,
    selection_json TEXT,
    resolved_at TEXT,
    CHECK(preparation_work_id IS NULL OR preparation_work_id != work_id)
  )`,

  `CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    work_id TEXT NOT NULL REFERENCES works(id),
    thread_id TEXT NOT NULL REFERENCES threads(id),
    session_id TEXT NOT NULL REFERENCES sessions(id),
    workspace_id TEXT REFERENCES thread_workspaces(id),
    status TEXT NOT NULL CHECK(status IN ('claimed', 'session_ready', 'running', 'completed', 'failed', 'stopped', 'interrupted')),
    os_pgid INTEGER,
    os_boot_id TEXT,
    os_pgid_start_time TEXT,
    native_session_id TEXT,
    mentionable_targets_json TEXT,
    terminal_output TEXT,
    failure_code TEXT,
    failure_message TEXT,
    published_post_id TEXT UNIQUE REFERENCES posts(id),
    released_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(thread_id, work_id) REFERENCES works(thread_id, id),
    FOREIGN KEY(thread_id, workspace_id) REFERENCES thread_workspaces(thread_id, id),
    FOREIGN KEY(thread_id, published_post_id) REFERENCES posts(thread_id, id)
  )`,

  `CREATE UNIQUE INDEX IF NOT EXISTS runs_active_thread
    ON runs(thread_id)
    WHERE released_at IS NULL`,

  `CREATE UNIQUE INDEX IF NOT EXISTS runs_active_session
    ON runs(session_id)
    WHERE released_at IS NULL`,

  `CREATE UNIQUE INDEX IF NOT EXISTS runs_active_workspace
    ON runs(workspace_id)
    WHERE workspace_id IS NOT NULL AND released_at IS NULL`,

  `CREATE INDEX IF NOT EXISTS runs_work_idx
    ON runs(work_id, created_at)`,

  `CREATE TABLE IF NOT EXISTS session_delivered_posts (
    session_id TEXT NOT NULL REFERENCES sessions(id),
    post_id TEXT NOT NULL REFERENCES posts(id),
    run_id TEXT REFERENCES runs(id),
    delivered_at TEXT NOT NULL,
    PRIMARY KEY(session_id, post_id)
  )`,

  `CREATE INDEX IF NOT EXISTS session_delivered_posts_run_idx
    ON session_delivered_posts(run_id)
    WHERE run_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS agent_post_operations (
    run_id TEXT NOT NULL REFERENCES runs(id),
    request_id TEXT NOT NULL,
    payload_fingerprint TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(run_id, request_id)
  )`,

  `CREATE TABLE IF NOT EXISTS router_tool_operations (
    run_id TEXT NOT NULL REFERENCES runs(id),
    operation_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    payload_fingerprint TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(run_id, operation_id)
  )`,
];
