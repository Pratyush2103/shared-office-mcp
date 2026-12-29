import OAuthProvider, {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
} from '@cloudflare/workers-oauth-provider';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { buildServer, type Env } from './tools';
import { ensureSchema } from './schema';

const OWNER = 'owner';
const MAX_FAILED_LOGINS = 8; // per IP, per 15 minutes

// ---------- helpers ----------
const escape = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}
// Constant-time comparison of two secrets (hash first so lengths match).
async function safeEqual(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const [x, y] = await Promise.all([sha256(a), sha256(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function originOf(request: Request, env: Env): string {
  return (env.PUBLIC_URL || new URL(request.url).origin).replace(/\/+$/, '');
}

// ---------- the MCP endpoint (only reached with a valid token) ----------
const mcpHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'GET' || request.method === 'DELETE') {
      // Stateless server: no SSE stream or sessions to resume or end.
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    }
    await ensureSchema(env.DB);
    const server = buildServer(env, originOf(request, env));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless: every request stands alone
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

// ---------- sign-in / consent page ----------
function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8');
  // No form-action rule: browsers apply it to the redirect back to the app after Allow, which left the page hanging.
  headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
  headers.set('X-Frame-Options', 'DENY');
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:460px;margin:48px auto;padding:0 20px;color:#222}
h1{font-size:22px}input[type=password]{width:100%;padding:10px;font-size:16px;box-sizing:border-box;margin:6px 0 14px}
button{padding:10px 18px;font-size:16px;margin-right:8px;cursor:pointer}.warn{background:#fff4e5;padding:10px;border-radius:6px}
.err{color:#b00020}.muted{color:#666;font-size:14px}</style></head><body>${body}</body></html>`,
    { status, headers }
  );
}

function consentForm(d: ConsentDescription, error = ''): string {
  const origin = d.clientDomain
    ? `Published by <strong>${escape(d.clientDomain)}</strong>.`
    : 'This app registered itself, so its name is not verified.';
  return `<h1>Connect ${escape(d.clientName || 'an app')} to your shared office?</h1>
<p>${origin} Access will be sent to <strong>${escape(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p class="warn"><strong>This sends access to an app on your computer.</strong> Continue only if you just started connecting from it.</p>' : ''}
<p class="muted">It will be able to read and write your shared notes, tasks, files and memory.</p>
${error ? `<p class="err">${escape(error)}</p>` : ''}
<form method="post">
  <label>Owner passcode<input type="password" name="passcode" autocomplete="current-password" autofocus></label>
  <button name="decision" value="approve">Allow</button>
  <button name="decision" value="deny">Deny</button>
</form>`;
}

async function tooManyAttempts(env: Env, ip: string): Promise<boolean> {
  const n = Number((await env.OAUTH_KV.get(`login-fail:${ip}`)) ?? '0');
  return n >= MAX_FAILED_LOGINS;
}
async function recordFailure(env: Env, ip: string) {
  const key = `login-fail:${ip}`;
  const n = Number((await env.OAUTH_KV.get(key)) ?? '0') + 1;
  await env.OAUTH_KV.put(key, String(n), { expirationTtl: 900 });
}

// The sign-in page carries the whole OAuth request in its own URL, so it works without cookies.
// (Some browsers and app pop-ups drop the consent cookie, which caused "not started in this browser".)
async function authorize(request: Request, env: Env & { OAUTH_PROVIDER: any }): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  try {
    if (request.method !== 'GET' && request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const authReq = await oauth.parseAuthRequest(request); // validates client, redirect URI, PKCE and resource from the URL
    if (request.method === 'GET') {
      const details = await oauth.describeConsent(authReq);
      return page('Connect to your shared office', consentForm(details));
    }

    // POST: the form posts back to this same URL. Refuse posts from other sites.
    const origin = request.headers.get('Origin');
    if (origin && origin !== new URL(request.url).origin && origin !== 'null') {
      return page('Could not connect', '<h1>Could not connect</h1><p>Start again from your app.</p>', 403);
    }
    const form = await request.formData();
    if (form.get('decision') !== 'approve') {
      return Response.redirect(authorizationErrorRedirect(authReq, 'access_denied'), 302);
    }
    if (await tooManyAttempts(env, ip)) {
      return page('Try again later', '<h1>Too many wrong passcodes</h1><p>Wait 15 minutes, then start connecting again from your app.</p>', 429);
    }
    if (!(await safeEqual(String(form.get('passcode') ?? ''), env.OWNER_PASSCODE))) {
      await recordFailure(env, ip);
      const details = await oauth.describeConsent(authReq);
      return page('Wrong passcode', consentForm(details, 'That passcode is wrong.'), 401);
    }
    const scope = (authReq.scope as string[]).filter((s) => s === 'mcp' || s === 'offline_access');
    const { redirectTo } = await oauth.completeAuthorization({
      request: authReq,
      userId: OWNER,
      metadata: { connectedAt: new Date().toISOString() },
      scope: scope.length ? scope : ['mcp'],
      props: { userId: OWNER, via: 'oauth' },
      revokeExistingGrants: false, // let several apps and agents stay connected at once
    });
    return new Response(null, { status: 302, headers: { Location: redirectTo, 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof AuthorizationError && (error as any).redirectTo) {
      return Response.redirect((error as any).redirectTo, 302);
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const msg = error instanceof AuthorizationError ? (error as any).description ?? 'Request not valid.' : 'This app could not be verified.';
      return page('Could not connect', `<h1>Could not connect</h1><p>${escape(String(msg))}</p><p>Start again from your app.</p>`, 400);
    }
    throw error;
  }
}

const defaultHandler = {
  async fetch(request: Request, env: Env & { OAUTH_PROVIDER: any }): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') return authorize(request, env);
    if (url.pathname === '/' || url.pathname === '/health') {
      return Response.json({ name: 'shared-office MCP server', mcp_endpoint: `${originOf(request, env)}/mcp`, ok: true });
    }
    if (url.pathname.startsWith('/item/')) {
      return new Response('This item lives in your shared office. Open it from a connected agent with the fetch tool.', {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }
    return new Response('Not found', { status: 404 });
  },
};

// ---------- wire it together ----------
// The OAuth resource must be the exact public URL of /mcp, so build the provider per origin.
const providers = new Map<string, OAuthProvider<Env>>();
function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    const resource = `${origin}/mcp`;
    p = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcpHandler as any,
      defaultHandler: defaultHandler as any,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: ['mcp', 'offline_access'],
      requiredScopes: ['mcp'],
      resourceMetadata: {
        resource,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        resource_name: 'Shared office (notes, tasks, files, memory)',
      },
      accessTokenTTL: 3600,
      refreshTokenTTL: 60 * 60 * 24 * 90,
      // API agents (xAI API, OpenAI Responses API, Claude API, scripts) can send the owner API key instead of OAuth.
      resolveExternalToken: async ({ token, env }: { token: string; env: Env }) => {
        if (await safeEqual(token, env.OWNER_API_KEY)) {
          return { props: { userId: OWNER, via: 'api_key' }, audience: resource };
        }
        return null;
      },
    } as any);
    providers.set(origin, p);
  }
  return p;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!env.OWNER_PASSCODE || env.OWNER_PASSCODE.length < 12 || !env.OWNER_API_KEY || env.OWNER_API_KEY.length < 24) {
      return new Response(
        'Server not configured: set OWNER_PASSCODE (12+ characters) and OWNER_API_KEY (24+ characters) as secrets.',
        { status: 500 }
      );
    }
    return providerFor(originOf(request, env)).fetch(request, env, ctx);
  },
};
