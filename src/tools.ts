import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  OWNER_PASSCODE: string;
  OWNER_API_KEY: string;
  PUBLIC_URL?: string;
}

const MAX_FILE_BYTES = 900_000; // D1 rows top out near 1 MB; keep files under that.
const TASK_STATUSES = ['todo', 'in_progress', 'blocked', 'done', 'cancelled'] as const;
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

const agentField = z
  .string()
  .max(80)
  .optional()
  .describe('Name of the agent making this call, e.g. "chatgpt-researcher" or "claude-builder". Recorded with the change.');

const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;
const REMOVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

function ok(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] };
}
function fail(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const who = (agent?: string) => (agent && agent.trim()) || 'unknown';
const normTags = (tags?: string[]) =>
  (tags ?? []).map((t) => t.trim().toLowerCase().replace(/,/g, ' ')).filter(Boolean).join(',');
const splitTags = (s: string) => (s ? s.split(',') : []);
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;

async function log(env: Env, agent: string, action: string, target: string, summary = '') {
  await env.DB.prepare('INSERT INTO activity (agent, action, target, summary) VALUES (?, ?, ?, ?)')
    .bind(agent, action, target, summary.slice(0, 200))
    .run();
}

function noteOut(r: any, full = true) {
  return {
    id: `note:${r.id}`,
    title: r.title,
    ...(full ? { body: r.body } : { preview: String(r.body).slice(0, 200) }),
    tags: splitTags(r.tags),
    created_by: r.created_by,
    updated_by: r.updated_by,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}
const taskOut = (r: any) => ({ ...r, id: `task:${r.id}` });
function fileMeta(r: any) {
  return {
    id: `file:${r.path}`,
    path: r.path,
    mime_type: r.mime_type,
    encoding: r.encoding,
    size_bytes: r.size_bytes,
    version: r.version,
    description: r.description,
    updated_by: r.updated_by,
    updated_at: r.updated_at,
  };
}
const numId = (id: string | number, prefix: string) => Number(String(id).replace(`${prefix}:`, ''));

export function buildServer(env: Env, origin = ''): McpServer {
  const base = (env.PUBLIC_URL || origin).replace(/\/+$/, '');
  const server = new McpServer(
    { name: 'shared-office', version: '1.0.0' },
    {
      instructions:
        'Shared workspace for a group of AI agents working for one person. Use notes for write-ups, tasks for work and hand-offs between agents, ' +
        'files for outputs, and memory for short facts every agent should know. Always pass your own agent name in "agent". ' +
        'Call get_activity first to see what other agents did recently.',
    }
  );

  // ---------- Overview ----------
  server.registerTool(
    'get_activity',
    {
      title: 'Recent activity',
      description: 'List the most recent changes made by any agent (newest first), plus counts of open tasks. A good first call.',
      inputSchema: { limit: z.number().int().min(1).max(100).optional().describe('How many entries, default 25') },
      annotations: READ,
    },
    async ({ limit }) => {
      const rows = await env.DB.prepare('SELECT agent, action, target, summary, at FROM activity ORDER BY id DESC LIMIT ?')
        .bind(limit ?? 25)
        .all();
      const counts = await env.DB.prepare(
        "SELECT status, COUNT(*) AS n FROM tasks WHERE status NOT IN ('done','cancelled') GROUP BY status"
      ).all();
      return ok({ open_tasks: counts.results, recent: rows.results });
    }
  );

  // ---------- Notes ----------
  server.registerTool(
    'save_note',
    {
      title: 'Save a note',
      description: 'Create a new note (research, meeting notes, write-ups). Returns its id.',
      inputSchema: {
        title: z.string().min(1).max(300),
        body: z.string().max(200_000).describe('Markdown text'),
        tags: z.array(z.string().max(40)).max(20).optional(),
        agent: agentField,
      },
      annotations: WRITE,
    },
    async ({ title, body, tags, agent }) => {
      const a = who(agent);
      const r = await env.DB.prepare(
        'INSERT INTO notes (title, body, tags, created_by, updated_by) VALUES (?, ?, ?, ?, ?) RETURNING *'
      )
        .bind(title, body, normTags(tags), a, a)
        .first();
      await log(env, a, 'save_note', `note:${(r as any).id}`, title);
      return ok(noteOut(r));
    }
  );

  server.registerTool(
    'update_note',
    {
      title: 'Update a note',
      description: 'Change a note\'s title, body or tags. Set append=true to add the body text to the end instead of replacing it.',
      inputSchema: {
        id: z.string().describe('Note id, e.g. "note:12" or "12"'),
        title: z.string().min(1).max(300).optional(),
        body: z.string().max(200_000).optional(),
        append: z.boolean().optional(),
        tags: z.array(z.string().max(40)).max(20).optional(),
        agent: agentField,
      },
      annotations: WRITE,
    },
    async ({ id, title, body, append, tags, agent }) => {
      const n = numId(id, 'note');
      const cur: any = await env.DB.prepare('SELECT * FROM notes WHERE id = ? AND archived = 0').bind(n).first();
      if (!cur) return fail(`No note ${id}`);
      const newBody = body === undefined ? cur.body : append ? `${cur.body}\n\n${body}` : body;
      const a = who(agent);
      const r = await env.DB.prepare(
        'UPDATE notes SET title = ?, body = ?, tags = ?, updated_by = ?, updated_at = ? WHERE id = ? RETURNING *'
      )
        .bind(title ?? cur.title, newBody, tags ? normTags(tags) : cur.tags, a, now(), n)
        .first();
      await log(env, a, 'update_note', `note:${n}`, title ?? cur.title);
      return ok(noteOut(r));
    }
  );

  server.registerTool(
    'list_notes',
    {
      title: 'List notes',
      description: 'List notes, newest first. Filter by tag and/or words in the title or body.',
      inputSchema: {
        query: z.string().max(200).optional(),
        tag: z.string().max(40).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: READ,
    },
    async ({ query, tag, limit }) => {
      let sql = 'SELECT * FROM notes WHERE archived = 0';
      const args: unknown[] = [];
      if (query) {
        sql += " AND (title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')";
        args.push(like(query), like(query));
      }
      if (tag) {
        sql += " AND (',' || tags || ',') LIKE ? ESCAPE '\\'";
        args.push(like(`,${tag.trim().toLowerCase()},`));
      }
      sql += ' ORDER BY updated_at DESC LIMIT ?';
      args.push(limit ?? 20);
      const rows = await env.DB.prepare(sql).bind(...args).all();
      return ok(rows.results.map((r) => noteOut(r, false)));
    }
  );

  server.registerTool(
    'read_note',
    {
      title: 'Read a note',
      description: 'Read one note in full.',
      inputSchema: { id: z.string().describe('Note id, e.g. "note:12"') },
      annotations: READ,
    },
    async ({ id }) => {
      const r = await env.DB.prepare('SELECT * FROM notes WHERE id = ? AND archived = 0').bind(numId(id, 'note')).first();
      return r ? ok(noteOut(r)) : fail(`No note ${id}`);
    }
  );

  server.registerTool(
    'archive_note',
    {
      title: 'Archive a note',
      description: 'Hide a note from lists and search. It is kept in the database and can be restored by the owner.',
      inputSchema: { id: z.string(), agent: agentField },
      annotations: REMOVE,
    },
    async ({ id, agent }) => {
      const n = numId(id, 'note');
      const res = await env.DB.prepare('UPDATE notes SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0')
        .bind(now(), n)
        .run();
      if (!res.meta.changes) return fail(`No note ${id}`);
      await log(env, who(agent), 'archive_note', `note:${n}`);
      return ok({ archived: `note:${n}` });
    }
  );

  // ---------- Tasks ----------
  server.registerTool(
    'create_task',
    {
      title: 'Create a task',
      description: 'Add a task to the shared board, optionally assigned to an agent. Use this to hand work to another agent.',
      inputSchema: {
        title: z.string().min(1).max(300),
        details: z.string().max(50_000).optional(),
        assigned_to: z.string().max(80).optional().describe('Agent name that should do it, or "pratyush" for the human'),
        priority: z.enum(PRIORITIES).optional(),
        due: z.string().max(40).optional().describe('ISO date, e.g. 2026-12-31'),
        agent: agentField,
      },
      annotations: WRITE,
    },
    async ({ title, details, assigned_to, priority, due, agent }) => {
      const a = who(agent);
      const r: any = await env.DB.prepare(
        'INSERT INTO tasks (title, details, assigned_to, priority, due, created_by) VALUES (?, ?, ?, ?, ?, ?) RETURNING *'
      )
        .bind(title, details ?? '', (assigned_to ?? '').trim().toLowerCase(), priority ?? 'normal', due ?? '', a)
        .first();
      await log(env, a, 'create_task', `task:${r.id}`, `${title}${assigned_to ? ` -> ${assigned_to}` : ''}`);
      return ok(taskOut(r));
    }
  );

  server.registerTool(
    'list_tasks',
    {
      title: 'List tasks',
      description: 'List tasks on the board. By default shows open tasks (not done or cancelled), highest priority first.',
      inputSchema: {
        status: z.enum([...TASK_STATUSES, 'open', 'all'] as [string, ...string[]]).optional().describe('Default "open"'),
        assigned_to: z.string().max(80).optional(),
        query: z.string().max(200).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: READ,
    },
    async ({ status, assigned_to, query, limit }) => {
      let sql = 'SELECT * FROM tasks WHERE 1=1';
      const args: unknown[] = [];
      const s = status ?? 'open';
      if (s === 'open') sql += " AND status NOT IN ('done','cancelled')";
      else if (s !== 'all') {
        sql += ' AND status = ?';
        args.push(s);
      }
      if (assigned_to) {
        sql += ' AND assigned_to = ?';
        args.push(assigned_to.trim().toLowerCase());
      }
      if (query) {
        sql += " AND (title LIKE ? ESCAPE '\\' OR details LIKE ? ESCAPE '\\')";
        args.push(like(query), like(query));
      }
      sql +=
        " ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END, updated_at DESC LIMIT ?";
      args.push(limit ?? 50);
      const rows = await env.DB.prepare(sql).bind(...args).all();
      return ok(rows.results.map(taskOut));
    }
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get a task',
      description: 'Read one task with its full comment and hand-off history.',
      inputSchema: { id: z.string().describe('Task id, e.g. "task:7"') },
      annotations: READ,
    },
    async ({ id }) => {
      const n = numId(id, 'task');
      const r = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(n).first();
      if (!r) return fail(`No task ${id}`);
      const c = await env.DB.prepare('SELECT agent, comment, created_at FROM task_comments WHERE task_id = ? ORDER BY id')
        .bind(n)
        .all();
      return ok({ ...taskOut(r), comments: c.results });
    }
  );

  server.registerTool(
    'update_task',
    {
      title: 'Update or hand off a task',
      description:
        'Change a task\'s status, assignee, priority, due date or details, and/or add a comment. To hand off, set assigned_to to the next agent and explain in comment.',
      inputSchema: {
        id: z.string(),
        status: z.enum(TASK_STATUSES).optional(),
        assigned_to: z.string().max(80).optional(),
        priority: z.enum(PRIORITIES).optional(),
        due: z.string().max(40).optional(),
        details: z.string().max(50_000).optional(),
        comment: z.string().max(20_000).optional().describe('Progress note, result, or hand-off message'),
        agent: agentField,
      },
      annotations: WRITE,
    },
    async ({ id, status, assigned_to, priority, due, details, comment, agent }) => {
      const n = numId(id, 'task');
      const cur: any = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(n).first();
      if (!cur) return fail(`No task ${id}`);
      const a = who(agent);
      const changes: string[] = [];
      if (status && status !== cur.status) changes.push(`status ${cur.status} -> ${status}`);
      const assignee = assigned_to !== undefined ? assigned_to.trim().toLowerCase() : cur.assigned_to;
      if (assignee !== cur.assigned_to) changes.push(`assigned ${cur.assigned_to || 'nobody'} -> ${assignee || 'nobody'}`);
      const r = await env.DB.prepare(
        'UPDATE tasks SET status = ?, assigned_to = ?, priority = ?, due = ?, details = ?, updated_at = ? WHERE id = ? RETURNING *'
      )
        .bind(status ?? cur.status, assignee, priority ?? cur.priority, due ?? cur.due, details ?? cur.details, now(), n)
        .first();
      const text = [changes.join('; '), comment].filter(Boolean).join(' | ');
      if (text) {
        await env.DB.prepare('INSERT INTO task_comments (task_id, agent, comment) VALUES (?, ?, ?)').bind(n, a, text).run();
      }
      await log(env, a, 'update_task', `task:${n}`, text || 'edited');
      return ok(taskOut(r));
    }
  );

  // ---------- Files ----------
  server.registerTool(
    'save_file',
    {
      title: 'Save a file',
      description:
        'Save an output file at a path (e.g. "reports/tata-power/v3.md"). Saving to an existing path replaces it and bumps its version. ' +
        'Text goes in as-is; binary files (PDF, images) as base64 with encoding="base64". Max about 900 KB.',
      inputSchema: {
        path: z.string().min(1).max(300).regex(/^[A-Za-z0-9._\-\/ ]+$/, 'Letters, digits, . _ - / and spaces only'),
        content: z.string(),
        encoding: z.enum(['text', 'base64']).optional(),
        mime_type: z.string().max(100).optional(),
        description: z.string().max(500).optional(),
        agent: agentField,
      },
      annotations: WRITE,
    },
    async ({ path, content, encoding, mime_type, description, agent }) => {
      const p = path.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
      if (p.split('/').some((seg) => seg === '..' || seg === '.')) return fail('Path may not contain . or .. segments');
      const enc = encoding ?? 'text';
      const size = enc === 'base64' ? Math.floor((content.length * 3) / 4) : new TextEncoder().encode(content).length;
      if (content.length > MAX_FILE_BYTES) return fail(`File too large (${size} bytes). Limit is about 900 KB.`);
      const a = who(agent);
      const r = await env.DB.prepare(
        `INSERT INTO files (path, content, encoding, mime_type, description, size_bytes, created_by, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET content = excluded.content, encoding = excluded.encoding,
           mime_type = excluded.mime_type, description = CASE WHEN excluded.description = '' THEN files.description ELSE excluded.description END,
           size_bytes = excluded.size_bytes, updated_by = excluded.updated_by, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now'),
           version = files.version + 1, archived = 0
         RETURNING *`
      )
        .bind(p, content, enc, mime_type ?? (enc === 'text' ? 'text/plain' : 'application/octet-stream'), description ?? '', size, a, a)
        .first();
      await log(env, a, 'save_file', `file:${p}`, description ?? '');
      return ok(fileMeta(r));
    }
  );

  server.registerTool(
    'list_files',
    {
      title: 'List files',
      description: 'List saved files, optionally under a folder prefix (e.g. "reports/").',
      inputSchema: { prefix: z.string().max(300).optional(), limit: z.number().int().min(1).max(500).optional() },
      annotations: READ,
    },
    async ({ prefix, limit }) => {
      const rows = await env.DB.prepare(
        "SELECT path, mime_type, encoding, size_bytes, version, description, updated_by, updated_at FROM files WHERE archived = 0 AND path LIKE ? ESCAPE '\\' ORDER BY path LIMIT ?"
      )
        .bind(`${(prefix ?? '').replace(/^\/+/, '').replace(/[\\%_]/g, (c) => '\\' + c)}%`, limit ?? 100)
        .all();
      return ok(rows.results.map(fileMeta));
    }
  );

  server.registerTool(
    'read_file',
    {
      title: 'Read a file',
      description: 'Read a saved file. Text files come back as text; binary files as base64.',
      inputSchema: { path: z.string().max(300) },
      annotations: READ,
    },
    async ({ path }) => {
      const p = path.replace(/^file:/, '').replace(/^\/+/, '');
      const r: any = await env.DB.prepare('SELECT * FROM files WHERE path = ? AND archived = 0').bind(p).first();
      if (!r) return fail(`No file at ${p}`);
      return ok({ ...fileMeta(r), content: r.content });
    }
  );

  server.registerTool(
    'archive_file',
    {
      title: 'Archive a file',
      description: 'Hide a file from lists and search. It stays in the database and can be restored by the owner.',
      inputSchema: { path: z.string().max(300), agent: agentField },
      annotations: REMOVE,
    },
    async ({ path, agent }) => {
      const p = path.replace(/^file:/, '').replace(/^\/+/, '');
      const res = await env.DB.prepare('UPDATE files SET archived = 1 WHERE path = ? AND archived = 0').bind(p).run();
      if (!res.meta.changes) return fail(`No file at ${p}`);
      await log(env, who(agent), 'archive_file', `file:${p}`);
      return ok({ archived: `file:${p}` });
    }
  );

  // ---------- Shared memory ----------
  server.registerTool(
    'remember',
    {
      title: 'Remember a fact',
      description:
        'Store a short fact or preference every agent should know, under a key (e.g. key "pratyush.writing_style"). Saving an existing key replaces its value. ' +
        'Use namespace to group facts (default "shared").',
      inputSchema: {
        key: z.string().min(1).max(200),
        value: z.string().max(20_000),
        namespace: z.string().max(80).optional(),
        agent: agentField,
      },
      annotations: WRITE,
    },
    async ({ key, value, namespace, agent }) => {
      const ns = (namespace ?? 'shared').trim().toLowerCase() || 'shared';
      const a = who(agent);
      await env.DB.prepare(
        `INSERT INTO memory (namespace, key, value, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by,
           updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')`
      )
        .bind(ns, key, value, a)
        .run();
      await log(env, a, 'remember', `memory:${ns}/${key}`, value);
      return ok({ id: `memory:${ns}/${key}`, namespace: ns, key, value });
    }
  );

  server.registerTool(
    'recall',
    {
      title: 'Recall memory',
      description: 'Get one memory by key, or list every memory in a namespace when key is left out.',
      inputSchema: { key: z.string().max(200).optional(), namespace: z.string().max(80).optional() },
      annotations: READ,
    },
    async ({ key, namespace }) => {
      const ns = (namespace ?? 'shared').trim().toLowerCase() || 'shared';
      if (key) {
        const r = await env.DB.prepare('SELECT * FROM memory WHERE namespace = ? AND key = ?').bind(ns, key).first();
        return r ? ok(r) : fail(`Nothing remembered under ${ns}/${key}`);
      }
      const rows = await env.DB.prepare('SELECT * FROM memory WHERE namespace = ? ORDER BY key LIMIT 500').bind(ns).all();
      return ok(rows.results);
    }
  );

  server.registerTool(
    'search_memory',
    {
      title: 'Search memory',
      description: 'Find memories whose key or value contains the given words, across all namespaces.',
      inputSchema: { query: z.string().min(1).max(200), limit: z.number().int().min(1).max(100).optional() },
      annotations: READ,
    },
    async ({ query, limit }) => {
      const rows = await env.DB.prepare(
        "SELECT * FROM memory WHERE key LIKE ? ESCAPE '\\' OR value LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?"
      )
        .bind(like(query), like(query), limit ?? 20)
        .all();
      return ok(rows.results);
    }
  );

  server.registerTool(
    'forget',
    {
      title: 'Forget a memory',
      description: 'Delete one memory by key. This cannot be undone.',
      inputSchema: { key: z.string().max(200), namespace: z.string().max(80).optional(), agent: agentField },
      annotations: REMOVE,
    },
    async ({ key, namespace, agent }) => {
      const ns = (namespace ?? 'shared').trim().toLowerCase() || 'shared';
      const res = await env.DB.prepare('DELETE FROM memory WHERE namespace = ? AND key = ?').bind(ns, key).run();
      if (!res.meta.changes) return fail(`Nothing remembered under ${ns}/${key}`);
      await log(env, who(agent), 'forget', `memory:${ns}/${key}`);
      return ok({ forgot: `memory:${ns}/${key}` });
    }
  );

  // ---------- search / fetch (the pair ChatGPT deep research and company knowledge look for) ----------
  server.registerTool(
    'search',
    {
      title: 'Search everything',
      description: 'Search notes, tasks, files and memory at once. Returns ids that fetch can open.',
      inputSchema: { query: z.string().min(1).max(200) },
      annotations: READ,
    },
    async ({ query }) => {
      const q = like(query);
      const [notes, tasks, files, mem] = await Promise.all([
        env.DB.prepare("SELECT id, title FROM notes WHERE archived = 0 AND (title LIKE ?1 ESCAPE '\\' OR body LIKE ?1 ESCAPE '\\') ORDER BY updated_at DESC LIMIT 10").bind(q).all(),
        env.DB.prepare("SELECT id, title FROM tasks WHERE title LIKE ?1 ESCAPE '\\' OR details LIKE ?1 ESCAPE '\\' ORDER BY updated_at DESC LIMIT 10").bind(q).all(),
        env.DB.prepare("SELECT path FROM files WHERE archived = 0 AND encoding = 'text' AND (path LIKE ?1 ESCAPE '\\' OR content LIKE ?1 ESCAPE '\\' OR description LIKE ?1 ESCAPE '\\') ORDER BY updated_at DESC LIMIT 10").bind(q).all(),
        env.DB.prepare("SELECT namespace, key FROM memory WHERE key LIKE ?1 ESCAPE '\\' OR value LIKE ?1 ESCAPE '\\' ORDER BY updated_at DESC LIMIT 10").bind(q).all(),
      ]);
      const results = [
        ...notes.results.map((r: any) => ({ id: `note:${r.id}`, title: `Note: ${r.title}` })),
        ...tasks.results.map((r: any) => ({ id: `task:${r.id}`, title: `Task: ${r.title}` })),
        ...files.results.map((r: any) => ({ id: `file:${r.path}`, title: `File: ${r.path}` })),
        ...mem.results.map((r: any) => ({ id: `memory:${r.namespace}/${r.key}`, title: `Memory: ${r.namespace}/${r.key}` })),
      ].map((r) => ({ ...r, url: `${base}/item/${encodeURIComponent(r.id)}` }));
      return ok({ results });
    }
  );

  server.registerTool(
    'fetch',
    {
      title: 'Open an item',
      description: 'Open any item returned by search, by its id (note:…, task:…, file:…, memory:…).',
      inputSchema: { id: z.string().min(3).max(400) },
      annotations: READ,
    },
    async ({ id }) => {
      const [kind, ...rest] = id.split(':');
      const ref = rest.join(':');
      const url = `${base}/item/${encodeURIComponent(id)}`;
      if (kind === 'note') {
        const r: any = await env.DB.prepare('SELECT * FROM notes WHERE id = ? AND archived = 0').bind(Number(ref)).first();
        if (r) return ok({ id, title: r.title, text: r.body, url, metadata: noteOut(r, false) });
      } else if (kind === 'task') {
        const r: any = await env.DB.prepare('SELECT * FROM tasks WHERE id = ?').bind(Number(ref)).first();
        if (r) {
          const c = await env.DB.prepare('SELECT agent, comment, created_at FROM task_comments WHERE task_id = ? ORDER BY id').bind(Number(ref)).all();
          const text = `${r.details}\n\nStatus: ${r.status}; assigned to ${r.assigned_to || 'nobody'}; priority ${r.priority}\n\n` +
            c.results.map((x: any) => `- ${x.created_at} ${x.agent}: ${x.comment}`).join('\n');
          return ok({ id, title: r.title, text, url, metadata: taskOut(r) });
        }
      } else if (kind === 'file') {
        const r: any = await env.DB.prepare('SELECT * FROM files WHERE path = ? AND archived = 0').bind(ref).first();
        if (r) return ok({ id, title: r.path, text: r.encoding === 'text' ? r.content : `[binary ${r.mime_type}, ${r.size_bytes} bytes; use read_file]`, url, metadata: fileMeta(r) });
      } else if (kind === 'memory') {
        const [ns, ...k] = ref.split('/');
        const r: any = await env.DB.prepare('SELECT * FROM memory WHERE namespace = ? AND key = ?').bind(ns, k.join('/')).first();
        if (r) return ok({ id, title: `${ns}/${r.key}`, text: r.value, url, metadata: r });
      }
      return fail(`Nothing found for ${id}`);
    }
  );

  return server;
}
