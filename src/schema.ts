// Creates the tables on first use, so no separate database step is needed. Keep in sync with schema.sql.
const STATEMENTS: string[] = [
  "CREATE TABLE IF NOT EXISTS notes ( id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT 'unknown', updated_by TEXT NOT NULL DEFAULT 'unknown', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), archived INTEGER NOT NULL DEFAULT 0 )",
  "CREATE TABLE IF NOT EXISTS tasks ( id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', priority TEXT NOT NULL DEFAULT 'normal', assigned_to TEXT NOT NULL DEFAULT '', due TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT 'unknown', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')) )",
  "CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status)",
  "CREATE INDEX IF NOT EXISTS tasks_assignee ON tasks(assigned_to)",
  "CREATE TABLE IF NOT EXISTS task_comments ( id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id), agent TEXT NOT NULL DEFAULT 'unknown', comment TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')) )",
  "CREATE INDEX IF NOT EXISTS task_comments_task ON task_comments(task_id)",
  "CREATE TABLE IF NOT EXISTS files ( path TEXT PRIMARY KEY, content TEXT NOT NULL, encoding TEXT NOT NULL DEFAULT 'text', mime_type TEXT NOT NULL DEFAULT 'text/plain', description TEXT NOT NULL DEFAULT '', size_bytes INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL DEFAULT 'unknown', updated_by TEXT NOT NULL DEFAULT 'unknown', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), archived INTEGER NOT NULL DEFAULT 0 )",
  "CREATE TABLE IF NOT EXISTS memory ( namespace TEXT NOT NULL DEFAULT 'shared', key TEXT NOT NULL, value TEXT NOT NULL, updated_by TEXT NOT NULL DEFAULT 'unknown', updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), PRIMARY KEY (namespace, key) )",
  "CREATE TABLE IF NOT EXISTS activity ( id INTEGER PRIMARY KEY AUTOINCREMENT, agent TEXT NOT NULL DEFAULT 'unknown', action TEXT NOT NULL, target TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')) )",
];

let ready: Promise<void> | null = null;
export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = db.batch(STATEMENTS.map((q) => db.prepare(q))).then(() => undefined).catch((e) => { ready = null; throw e; });
  }
  return ready;
}
