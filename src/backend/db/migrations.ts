import type { DatabaseSync } from "node:sqlite";

export interface Migration {
    version: number;
    name: string;
    sql: string;
}

/**
 * Append-only list. Never edit a released migration: add a new one.
 * The applied version is tracked in `PRAGMA user_version` plus the `schema_migrations` log.
 */
export const MIGRATIONS: Migration[] = [
    {
        version: 1,
        name: "initial schema",
        sql: `
CREATE TABLE conversations (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    model TEXT,
    system_prompt TEXT,
    summary TEXT,
    tainted INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_conversations_client ON conversations(client_id, updated_at DESC);
CREATE INDEX idx_conversations_session ON conversations(session_id);

CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('system','user','assistant','tool')),
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    model TEXT,
    tool_calls TEXT,
    tool_results TEXT,
    tool_name TEXT,
    tool_call_id TEXT,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    UNIQUE (conversation_id, seq)
);
CREATE INDEX idx_messages_created ON messages(created_at);

CREATE TABLE compactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    summary TEXT NOT NULL,
    messages_summarized INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_compactions_conversation ON compactions(conversation_id);

CREATE TABLE memories (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'fact',
    source TEXT,
    untrusted INTEGER NOT NULL DEFAULT 0,
    importance REAL NOT NULL DEFAULT 0.5,
    pinned INTEGER NOT NULL DEFAULT 0,
    access_count INTEGER NOT NULL DEFAULT 0,
    last_accessed_at INTEGER,
    tags TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_memories_hash ON memories(content_hash, untrusted);
CREATE INDEX idx_memories_created ON memories(created_at DESC);

CREATE TABLE memory_embeddings (
    memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
    model TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vector BLOB NOT NULL
);

CREATE TABLE scheduled_tasks (
    id TEXT PRIMARY KEY,
    instructions TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    recurring_every_ms INTEGER,
    created_at INTEGER NOT NULL,
    last_run_at INTEGER,
    origin TEXT,
    origin_sources TEXT
);
CREATE INDEX idx_tasks_due ON scheduled_tasks(due_at);

CREATE TABLE calendar_events (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    location TEXT,
    start_at INTEGER NOT NULL,
    end_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_events_start ON calendar_events(start_at);

CREATE TABLE subagent_runs (
    id TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    task TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
    result TEXT,
    error TEXT,
    client_id TEXT,
    conversation_id TEXT,
    parent_run_id TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
);
CREATE INDEX idx_subagent_runs_status ON subagent_runs(status, created_at DESC);

CREATE TABLE kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Full-text indexes (external content; kept in sync by triggers).
CREATE VIRTUAL TABLE memories_fts USING fts5(content, tags, content='memories', content_rowid='seq', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content, tags) VALUES (new.seq, new.content, new.tags);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES ('delete', old.seq, old.content, old.tags);
END;
CREATE TRIGGER memories_au AFTER UPDATE OF content, tags ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES ('delete', old.seq, old.content, old.tags);
    INSERT INTO memories_fts(rowid, content, tags) VALUES (new.seq, new.content, new.tags);
END;

-- Only conversational text is indexed (tool output can be huge and untrusted noise).
CREATE VIRTUAL TABLE messages_fts USING fts5(content, content='messages', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER messages_ai AFTER INSERT ON messages WHEN new.role IN ('user','assistant') BEGIN
    INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
END;
CREATE TRIGGER messages_ad AFTER DELETE ON messages WHEN old.role IN ('user','assistant') BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.id, old.content);
END;
`,
    },
    {
        version: 2,
        name: "subagent run lifecycle: timeout status, model, usage, mode, depth, taint",
        // SQLite cannot alter a CHECK constraint, so the table is rebuilt (rows are kept).
        sql: `
CREATE TABLE subagent_runs_v2 (
    id TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    task TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled','timeout')),
    result TEXT,
    error TEXT,
    client_id TEXT,
    conversation_id TEXT,
    parent_run_id TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    model TEXT,
    mode TEXT NOT NULL DEFAULT 'background',
    depth INTEGER NOT NULL DEFAULT 0,
    origin TEXT NOT NULL DEFAULT 'user',
    tainted INTEGER NOT NULL DEFAULT 0,
    taint_sources TEXT,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    steps INTEGER NOT NULL DEFAULT 0
);
INSERT INTO subagent_runs_v2 (id, agent, task, status, result, error, client_id, conversation_id, parent_run_id, created_at, started_at, finished_at)
    SELECT id, agent, task, status, result, error, client_id, conversation_id, parent_run_id, created_at, started_at, finished_at FROM subagent_runs;
DROP TABLE subagent_runs;
ALTER TABLE subagent_runs_v2 RENAME TO subagent_runs;
CREATE INDEX idx_subagent_runs_status ON subagent_runs(status, created_at DESC);
CREATE INDEX idx_subagent_runs_parent ON subagent_runs(parent_run_id);
`,
    },
    {
        version: 3,
        name: "session titles, message image references, compaction restore point",
        sql: `
ALTER TABLE conversations ADD COLUMN title TEXT;
ALTER TABLE messages ADD COLUMN image_ref TEXT;
ALTER TABLE compactions ADD COLUMN kept_from_seq INTEGER;
CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC, id DESC);
`,
    },
    {
        version: 4,
        name: "scheduled task owner, retry state and model role; proactive message inbox",
        sql: `
ALTER TABLE scheduled_tasks ADD COLUMN owner TEXT;
ALTER TABLE scheduled_tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE scheduled_tasks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE scheduled_tasks ADD COLUMN last_error TEXT;
ALTER TABLE scheduled_tasks ADD COLUMN model_role TEXT;
ALTER TABLE scheduled_tasks ADD COLUMN extra_instruction TEXT;
CREATE INDEX IF NOT EXISTS idx_tasks_status_due ON scheduled_tasks(status, due_at);

CREATE TABLE IF NOT EXISTS proactive_messages (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    task_id TEXT,
    title TEXT NOT NULL,
    fired_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ok','failed')),
    content TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_proactive_owner_unread ON proactive_messages(owner, read_at, fired_at);
`,
    },
    {
        version: 5,
        name: "remove orphaned scheduler run conversations",
        sql: `
DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE client_id = 'proactive-scheduler' AND session_id LIKE 'proactive-%');
DELETE FROM compactions WHERE conversation_id IN (SELECT id FROM conversations WHERE client_id = 'proactive-scheduler' AND session_id LIKE 'proactive-%');
DELETE FROM conversations WHERE client_id = 'proactive-scheduler' AND session_id LIKE 'proactive-%';
`,
    },
    {
        version: 6,
        name: "per-session model override",
        sql: `
ALTER TABLE conversations ADD COLUMN model_override TEXT;
`,
    },
    {
        version: 7,
        name: "index memory embeddings by model",
        sql: `
CREATE INDEX IF NOT EXISTS idx_memory_embeddings_model ON memory_embeddings(model, dim);
`,
    },
    {
        version: 8,
        name: "claude cli sessions",
        sql: `
CREATE TABLE claude_cli_sessions (
    provider_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    anchor TEXT NOT NULL DEFAULT '',
    turns INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (provider_id, conversation_id)
);
CREATE INDEX idx_claude_cli_sessions_updated ON claude_cli_sessions(updated_at);
`,
    },
    {
        version: 9,
        name: "claude cli session tool set",
        sql: `
ALTER TABLE claude_cli_sessions ADD COLUMN tools_hash TEXT NOT NULL DEFAULT '';
`,
    },
    {
        version: 10,
        name: "tool audit log",
        sql: `
CREATE TABLE tool_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    level TEXT NOT NULL,
    tool TEXT NOT NULL,
    args TEXT NOT NULL DEFAULT '',
    approval TEXT NOT NULL,
    success INTEGER,
    summary TEXT NOT NULL DEFAULT '',
    client_id TEXT,
    conversation_id TEXT,
    request_id TEXT,
    duration_ms INTEGER
);
CREATE INDEX idx_tool_audit_ts ON tool_audit(ts);
`,
    },
    {
        version: 11,
        name: "awareness watchers, events and alerts",
        sql: `
CREATE TABLE watchers (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL DEFAULT 'owner',
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    spec_json TEXT NOT NULL,
    rules_json TEXT NOT NULL DEFAULT '{}',
    origin TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user','external','builtin')),
    origin_sources TEXT NOT NULL DEFAULT '[]',
    default_urgency INTEGER NOT NULL DEFAULT 2,
    max_urgency INTEGER NOT NULL DEFAULT 2,
    break_quiet INTEGER NOT NULL DEFAULT 0,
    interval_ms INTEGER NOT NULL,
    next_run_at INTEGER NOT NULL,
    cursor_json TEXT,
    cooldown_ms INTEGER NOT NULL DEFAULT 900000,
    one_shot INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER,
    actions_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'ok',
    last_run_at INTEGER,
    last_error TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX idx_watchers_due ON watchers(enabled, next_run_at);

CREATE TABLE events (
    id TEXT PRIMARY KEY,
    watcher_id TEXT NOT NULL REFERENCES watchers(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    kind TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    ingested_at INTEGER NOT NULL,
    subject TEXT NOT NULL,
    facts_json TEXT NOT NULL,
    excerpt TEXT,
    untrusted INTEGER NOT NULL DEFAULT 0,
    taint_sources TEXT NOT NULL DEFAULT '[]',
    severity_hint INTEGER,
    status TEXT NOT NULL DEFAULT 'new',
    decision TEXT,
    alert_id TEXT
);
CREATE UNIQUE INDEX idx_events_dedupe ON events(watcher_id, dedupe_key);
CREATE INDEX idx_events_ingested ON events(ingested_at);

CREATE TABLE alerts (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL DEFAULT 'owner',
    watcher_id TEXT,
    alert_key TEXT NOT NULL,
    urgency INTEGER NOT NULL,
    break_quiet INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    spoken TEXT,
    event_ids TEXT NOT NULL DEFAULT '[]',
    event_count INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL CHECK (state IN ('pending','delivered','acked','snoozed','expired','suppressed','resolved')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deliver_after INTEGER,
    held INTEGER NOT NULL DEFAULT 0,
    escalation_step INTEGER NOT NULL DEFAULT 0,
    next_escalation_at INTEGER,
    expires_at INTEGER,
    cooldown_until INTEGER
);
CREATE INDEX idx_alerts_open ON alerts(owner, state, next_escalation_at);
CREATE INDEX idx_alerts_created ON alerts(created_at);
CREATE UNIQUE INDEX idx_alerts_open_key ON alerts(owner, alert_key) WHERE state IN ('pending','delivered','snoozed');

CREATE TABLE alert_deliveries (
    id TEXT PRIMARY KEY,
    alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    device_id TEXT,
    step INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER NOT NULL,
    shown_at INTEGER,
    result TEXT,
    error TEXT
);
CREATE INDEX idx_alert_deliveries_alert ON alert_deliveries(alert_id);

CREATE TABLE alert_acks (
    id TEXT PRIMARY KEY,
    alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    device_id TEXT,
    via TEXT NOT NULL,
    action TEXT NOT NULL,
    snooze_until INTEGER,
    at INTEGER NOT NULL
);
CREATE INDEX idx_alert_acks_alert ON alert_acks(alert_id);
`,
    },
    {
        version: 12,
        name: "alert escalation ladder",
        sql: `
ALTER TABLE alerts ADD COLUMN ladder_started_at INTEGER;
ALTER TABLE alerts ADD COLUMN ack_token TEXT;
ALTER TABLE alerts ADD COLUMN expired_unacked INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_alert_acks_at ON alert_acks(at);
`,
    },
    {
        version: 13,
        name: "alert push tokens, suggestions and digest",
        sql: `
ALTER TABLE alerts ADD COLUMN suggestions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE alerts ADD COLUMN digested_at INTEGER;

CREATE TABLE device_push_tokens (
    device_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'fcm',
    token TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE alert_actions (
    id TEXT PRIMARY KEY,
    alert_id TEXT NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
    suggestion_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '{}',
    mode TEXT NOT NULL CHECK (mode IN ('owner','auto')),
    status TEXT NOT NULL,
    error TEXT,
    at INTEGER NOT NULL
);
CREATE INDEX idx_alert_actions_alert ON alert_actions(alert_id);
CREATE INDEX idx_alert_actions_at ON alert_actions(mode, at);
`,
    },
    {
        version: 14,
        name: "control sessions and device audit chain",
        sql: `
CREATE TABLE control_sessions (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    scopes_json TEXT NOT NULL DEFAULT '[]',
    max_risk TEXT NOT NULL CHECK (max_risk IN ('R0','R1','R2','R3')),
    started_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    started_by TEXT NOT NULL,
    started_ref TEXT,
    ended_at INTEGER,
    end_reason TEXT
);
CREATE INDEX idx_control_sessions_device ON control_sessions(device_id, ended_at);

ALTER TABLE tool_audit ADD COLUMN source TEXT NOT NULL DEFAULT 'server';
ALTER TABLE tool_audit ADD COLUMN device_id TEXT;
ALTER TABLE tool_audit ADD COLUMN session_id TEXT;
ALTER TABLE tool_audit ADD COLUMN risk TEXT;
ALTER TABLE tool_audit ADD COLUMN seq INTEGER;
ALTER TABLE tool_audit ADD COLUMN prev_hash TEXT;
ALTER TABLE tool_audit ADD COLUMN hash TEXT;
ALTER TABLE tool_audit ADD COLUMN outcome TEXT;
CREATE UNIQUE INDEX idx_tool_audit_device_seq ON tool_audit(device_id, seq) WHERE source = 'device';
`,
    },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export function currentVersion(db: DatabaseSync): number {
    const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
    return row.user_version;
}

/** Applies pending migrations, each in its own transaction. Returns the versions applied. */
export function runMigrations(db: DatabaseSync, migrations: Migration[] = MIGRATIONS, now: () => number = Date.now): number[] {
    db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
    const from = currentVersion(db);
    const latest = migrations.length ? migrations[migrations.length - 1].version : 0;
    if (from > latest) {
        throw new Error(`Database schema v${from} is newer than this build (v${latest}); refusing to open it. Upgrade Jarvis.`);
    }
    const applied: number[] = [];
    for (const m of migrations) {
        if (m.version <= from) continue;
        db.exec("BEGIN IMMEDIATE");
        try {
            db.exec(m.sql);
            db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, now());
            db.exec(`PRAGMA user_version = ${m.version}`);
            db.exec("COMMIT");
        } catch (err) {
            db.exec("ROLLBACK");
            throw new Error(`Migration ${m.version} (${m.name}) failed: ${(err as Error).message}`);
        }
        applied.push(m.version);
    }
    return applied;
}
