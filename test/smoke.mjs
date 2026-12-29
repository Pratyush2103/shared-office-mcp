// Usage: node test/smoke.mjs <server-url> <api-key>
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [url, key] = process.argv.slice(2);
const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: { headers: { Authorization: `Bearer ${key}` } },
});
const client = new Client({ name: 'smoke-test', version: '1.0.0' });
await client.connect(transport);
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? '';
  if (r.isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text);
};
const tools = await client.listTools();
console.log('tools:', tools.tools.map((t) => t.name).join(', '));
const note = await call('save_note', { title: 'Smoke test note', body: 'Hello from the smoke test', tags: ['test'], agent: 'smoke' });
await call('update_note', { id: note.id, body: 'second line', append: true, agent: 'smoke' });
console.log('note:', (await call('read_note', { id: note.id })).body.replace(/\n/g, ' / '));
const task = await call('create_task', { title: 'Write market brief', assigned_to: 'chatgpt-researcher', priority: 'high', agent: 'smoke' });
await call('update_task', { id: task.id, status: 'in_progress', assigned_to: 'claude-writer', comment: 'Research done, over to you', agent: 'chatgpt-researcher' });
const t = await call('get_task', { id: task.id });
console.log('task:', t.status, t.assigned_to, '|', t.comments.map((c) => c.comment).join(' || '));
await call('save_file', { path: 'reports/test.md', content: '# Test file\nshared output', agent: 'smoke' });
const f2 = await call('save_file', { path: 'reports/test.md', content: '# Test file v2', agent: 'smoke' });
console.log('file version:', f2.version, '| read:', (await call('read_file', { path: 'reports/test.md' })).content);
await call('save_file', { path: 'bin/pixel.png', content: 'iVBORw0KGgo=', encoding: 'base64', mime_type: 'image/png', agent: 'smoke' });
console.log('files:', (await call('list_files', {})).map((f) => `${f.path}(${f.encoding})`).join(', '));
await call('remember', { key: 'pratyush.timezone', value: 'Asia/Kolkata', agent: 'smoke' });
console.log('recall:', (await call('recall', { key: 'pratyush.timezone' })).value);
console.log('search "test":', (await call('search', { query: 'test' })).results.map((r) => r.id).join(', '));
console.log('fetch task:', (await call('fetch', { id: task.id })).title);
console.log('forget:', JSON.stringify(await call('forget', { key: 'pratyush.timezone', agent: 'smoke' })));
try { await call('save_file', { path: '../etc/passwd', content: 'x' }); console.log('BAD: traversal accepted'); } catch { console.log('path traversal refused: ok'); }
console.log('activity entries:', (await call('get_activity', { limit: 50 })).recent.length);
await client.close();
console.log('ALL OK');
