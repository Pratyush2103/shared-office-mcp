# Shared office MCP server

One remote MCP server that all your agents on ChatGPT, Claude and Grok connect to, so they share the same notes, task board, files and memory.

## What's inside

20 tools, grouped by what they hold:

| Area | Tools |
| - | - |
| Overview | `get_activity` (who changed what, open task counts; a good first call) |
| Notes | `save_note`, `update_note` (replace or append), `list_notes`, `read_note`, `archive_note` |
| Tasks and hand-offs | `create_task`, `list_tasks`, `get_task` (with history), `update_task` (status, reassign, comment) |
| Files | `save_file` (text or base64, versioned by path), `list_files`, `read_file`, `archive_file` |
| Shared memory | `remember`, `recall`, `search_memory`, `forget` |
| Search across all | `search`, `fetch` (the pair ChatGPT's deep research looks for) |

Every write records which agent made it (`agent` field) in an activity log. Notes and files are archived, not deleted. Reads are marked read-only, so ChatGPT and Claude don't ask you to approve every lookup.

Limits: files up to about 900 KB each (fine for reports, markdown, CSVs and small PDFs). Storage is Cloudflare D1, 5 GB on the free plan.

## How agents get in

- **Chat apps (ChatGPT, Claude, Grok)** sign in with OAuth. When you add the connector, a page opens on your server and asks for your **owner passcode**. Each app then gets its own token, which refreshes by itself for up to 90 days.
- **API agents and scripts** (xAI API, OpenAI Responses API, Claude API, your own code) send the **owner API key** as `Authorization: Bearer <key>`.

Eight wrong passcodes from one address lock sign-in for 15 minutes. Secrets are only ever stored as Cloudflare secrets, never in code.

## Deploy from your phone

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Pratyush2103/shared-office-mcp)

Tap the button, sign in to Cloudflare and GitHub, and fill in the two secrets it asks for:
- `OWNER_PASSCODE`: 12 or more characters. You type it when an app connects.
- `OWNER_API_KEY`: a long random string (24+ characters) from your password manager. API agents send it.

Cloudflare creates the database and key store, and the server creates its tables on first use.

## Deploy from a computer (one time, about 5 minutes)

You need a free Cloudflare account and Node.js 20+ on your computer.

```sh
./setup.sh
```

It signs you in to Cloudflare, creates the database and key store, deploys, asks you to choose the owner passcode, and prints your server URL (`https://shared-mcp.<your-subdomain>.workers.dev/mcp`) and your API key. Save both in your password manager.

## Connect each platform

Use the `/mcp` URL that `setup.sh` printed.

### Claude (claude.ai, desktop, mobile)
1. Go to **Customize > Connectors** and click **Add custom connector**.
2. Paste the URL, leave OAuth settings on the default, and click **Add**.
3. Click **Connect**, type your owner passcode on the page that opens, and click **Allow**.
It then works in the desktop and mobile apps too. On the Free plan you can add one custom connector.

### Claude Code
```sh
claude mcp add --transport http shared-office https://shared-mcp.<sub>.workers.dev/mcp
```
Then run `/mcp` and sign in with the passcode.

### ChatGPT (web)
1. Turn on developer mode, then go to **chatgpt.com/plugins**, click **+** and **Add custom MCP server**.
2. Name it "Shared office", paste the URL, choose **OAuth**, accept the warning and select **Create as a plugin**.
3. Install it, sign in with your passcode, and use it in a chat by typing `@` and picking it.
ChatGPT asks you to confirm write actions (saving notes, tasks, files).

### Grok (grok.com)
1. Go to **grok.com/connectors**, click **New Connector**, then **Custom**.
2. Paste the URL and sign in with your passcode when asked.

### API agents (no sign-in page)

xAI API:
```json
"tools": [{ "type": "mcp", "server_url": "https://shared-mcp.<sub>.workers.dev/mcp",
            "server_label": "shared_office", "authorization": "<API key>" }]
```

OpenAI Responses API:
```json
"tools": [{ "type": "mcp", "server_label": "shared_office", "server_url": "https://shared-mcp.<sub>.workers.dev/mcp",
            "authorization": "<API key>", "require_approval": "never" }]
```

Claude API (MCP connector):
```json
"mcp_servers": [{ "type": "url", "url": "https://shared-mcp.<sub>.workers.dev/mcp",
                  "name": "shared_office", "authorization_token": "<API key>" }]
```

Grok Build CLI:
```sh
grok mcp add --transport http shared-office https://shared-mcp.<sub>.workers.dev/mcp --header "Authorization: Bearer ${SHARED_OFFICE_KEY}"
```

## Conventions to give your agents

Paste something like this into each agent's instructions:

> You share a workspace with other agents through the "shared office" tools. Start each job with `get_activity` and `list_tasks` for your name. Always pass your own name in `agent` (for example `chatgpt-researcher`). Hand work on with `update_task` (set `assigned_to` and explain in `comment`). Put long write-ups in notes, outputs in files under a folder per project, and short lasting facts in memory.

## Run it locally

```sh
npm install
printf 'OWNER_PASSCODE=test-passcode-123\nOWNER_API_KEY=test-api-key-abcdefghijklmnop\n' > .dev.vars
npm run dev:db && npm run dev       # serves http://127.0.0.1:8787/mcp
npm test                            # in another terminal: tool smoke test + full OAuth sign-in walk-through
```

## Back up and change keys

- Back up everything: `npm run backup` (writes `backup.sql`).
- New passcode or API key: `npx wrangler secret put OWNER_PASSCODE` (or `OWNER_API_KEY`). Apps already connected keep working; API agents need the new key.
- Sign every connected app out at once: run `npx wrangler kv namespace create OAUTH_KV`, put the new id in `wrangler.jsonc`, and `npm run deploy`. Each app then asks for the passcode again.
