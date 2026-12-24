import { AuthorizationError, CimdFetchError, OAuthProvider, type OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { claudeThinker } from '../anthropic';
import { Almanac, UserError } from '../core/almanac';
import { prepareWaiting } from '../core/companion';
import { dreamIfDue, eraseForgotten } from '../core/dream';
import { tidyIndex } from '../core/passages';
import type { Ports } from '../core/ports';
import { getSetting, getSettings, setSetting } from '../core/settings';
import { readTicket, useTicket } from '../core/tickets';
import { fromBase64, randomId, sha256 } from '../core/text';
import { createServer, type Caller } from '../mcp';
import { cloudflareFiles, d1Sql, r2Blobs, vectorize, workersAiEmbedder } from './adapters';
import { handleDownload, handleUpload } from './files';
import { checkPassphrase, setPassphrase } from './owner';
import { consentPage, html, messagePage, setupDonePage, setupPage } from './pages';

type AppEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const OWNER = 'owner';
const DAY = 86_400;
const DREAM_MINUTES = 11;
const MAX_FETCH_BYTES = 10 * 1024 * 1024;

function portsFor(env: Env): Ports {
  const blobs = r2Blobs(env.FILES);
  return {
    sql: d1Sql(env.DB),
    blobs,
    vectors: vectorize(env.VECTORS),
    embedder: workersAiEmbedder(env.AI),
    thinker: claudeThinker(() => env.ANTHROPIC_API_KEY.get()),
    files: cloudflareFiles(env, blobs),
    now: () => new Date(),
  };
}

async function fetchUrl(address: string) {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new UserError('That is not a web address.');
  }
  if (!/^https?:$/.test(url.protocol)) throw new UserError('Only http and https addresses can be saved.');
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'Almanac/1.0 (personal archive)' } }).catch(() => null);
  if (!response?.ok || !response.body) throw new UserError(`That address could not be read${response ? ` (it answered ${response.status})` : ''}. Pass the content as text instead.`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body as ReadableStream<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_FETCH_BYTES) throw new UserError('That is larger than 10 MB. Save it with an upload link instead.');
    chunks.push(chunk);
  }
  const mime = response.headers.get('Content-Type') ?? '';
  let name = decodeURIComponent(url.pathname.split('/').pop() || url.hostname);
  if (/text\/html/.test(mime) && !/\.html?$/.test(name)) name += '.html';
  return { bytes: new Uint8Array(await new Blob(chunks).arrayBuffer()), filename: name.slice(0, 200), mime };
}

/** Everything behind sign-in: the MCP endpoint. */
const mcp = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const caller = (ctx as unknown as { props: Caller }).props;
    const ports = portsFor(env);
    const almanac = new Almanac(ports, (work) => ctx.waitUntil(work));
    const { ownerName, timezone } = await getSettings(ports);
    const handler = createMcpHandler(() => createServer({ almanac, owner: ownerName, timezone, caller, publicUrl: env.PUBLIC_URL, fetchUrl, fromBase64 }), {
      responseMode: 'json',
      maxRequestBodySize: 20 * 1024 * 1024,
    });
    return handler.fetch(request);
  },
};

const site = {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    const ports = portsFor(env);
    const almanac = new Almanac(ports, (work) => ctx.waitUntil(work));
    if (pathname === '/authorize') return authorize(request, env, ports);
    if (pathname.startsWith('/setup/')) return setup(request, env, ports);
    if (pathname.startsWith('/upload/')) return handleUpload(request, almanac, env.FILES);
    if (pathname.startsWith('/file/')) return handleDownload(request, almanac, env.FILES);
    if (pathname === '/') return html(messagePage('Almanac', 'A private memory. There is nothing to see here without permission.'));
    return html(messagePage('Not found', 'There is no page at this address.'), 404);
  },
};

async function authorize(request: Request, env: AppEnv, ports: Ports): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    const authRequest = await oauth.parseAuthRequest(request.method === 'POST' ? new Request(request.url, { headers: request.headers }) : request);
    const details = await oauth.describeConsent(authRequest);
    if (request.method !== 'POST') {
      const consent = await oauth.beginConsent(authRequest);
      return withHeaders(html(consentPage(details, consent.handle)), consent.headers);
    }
    const form = await request.formData();
    const handle = String(form.get('handle'));
    if (form.get('decision') !== 'approve') {
      return new Response(null, { status: 302, headers: (await oauth.denyConsent(request, handle)).headers });
    }
    const verdict = await checkPassphrase(ports, String(form.get('passphrase') ?? ''), request.headers.get('CF-Connecting-IP') ?? '');
    if (verdict !== 'ok') {
      const problem = {
        wrong: 'That passphrase is not right.',
        blocked: 'Too many wrong attempts. Wait 15 minutes and try again.',
        'not set': 'No passphrase has been chosen yet. Open your setup link first, then come back.',
      }[verdict];
      return html(consentPage(details, handle, problem), verdict === 'blocked' ? 429 : 403);
    }
    const approved = await oauth.approveConsent(request, handle, { scope: ['memory'] });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: OWNER,
      metadata: { agent: details.clientName },
      scope: ['memory'],
      props: { agent: agentName(details.clientName) } satisfies Caller,
    });
    approved.headers.set('Location', redirectTo);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError) return html(messagePage('This did not work', `${error.description ?? 'The request was not valid.'} Start connecting again from the app.`), 400);
    if (error instanceof CimdFetchError) return html(messagePage('This did not work', 'The app that asked for access could not be verified.'), 400);
    throw error;
  }
}

function withHeaders(response: Response, extra: Headers): Response {
  // Cookies come from the consent helper; the page's own stricter headers stay.
  for (const cookie of extra.getSetCookie()) response.headers.append('Set-Cookie', cookie);
  return response;
}

/** "Claude Code (almanac)" and the like become the plain name of the agent. */
function agentName(client: string): string {
  return client.replace(/\s*\(.*\)\s*$/, '').trim().slice(0, 60) || 'Unknown agent';
}

async function setup(request: Request, env: Env, ports: Ports): Promise<Response> {
  const token = new URL(request.url).pathname.split('/')[2] ?? '';
  if (!(await readTicket(ports, 'owner-setup', token))) {
    return html(messagePage('Link no longer works', 'This setup link was already used or has expired.'), 410);
  }
  const nonce = randomId('n');
  if (request.method !== 'POST') return html(setupPage((await getSetting(ports, 'owner_name')) ?? '', nonce), 200, nonce);
  const form = await request.formData();
  const [name, passphrase, again, timezone] = ['name', 'passphrase', 'again', 'timezone'].map((k) => String(form.get(k) ?? ''));
  const problem = !name!.trim() ? 'Enter your name.' : passphrase!.length < 12 ? 'Use at least 12 characters.' : passphrase !== again ? 'The two passphrases are not the same.' : null;
  if (problem) return html(setupPage(name!, nonce, problem), 400, nonce);
  if (!(await useTicket(ports, token))) return html(messagePage('Link no longer works', 'This setup link was already used.'), 410);
  await setPassphrase(ports, passphrase!);
  await setSetting(ports, 'owner_name', name!.trim().slice(0, 60));
  try {
    if (timezone) {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
      await setSetting(ports, 'timezone', timezone);
    }
  } catch {
    console.log('ignored an unknown time zone');
  }
  return html(setupDonePage(`${env.PUBLIC_URL}/mcp`));
}

let provider: OAuthProvider<AppEnv> | undefined;

function oauthProvider(env: Env): OAuthProvider<AppEnv> {
  const resource = `${env.PUBLIC_URL}/mcp`;
  return (provider ??= new OAuthProvider<AppEnv>({
    apiRoute: '/mcp',
    apiHandler: mcp as never,
    defaultHandler: site as never,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: ['memory', 'offline_access'],
    requiredScopes: ['memory'],
    resourceMetadata: { resource, authorization_servers: [env.PUBLIC_URL], resource_name: 'Almanac' },
    accessTokenTTL: 3600,
    refreshTokenTTL: 180 * DAY,
    refreshTokenIdleTTL: 180 * DAY,
    // Personal access tokens, for agents that cannot sign in through a browser.
    async resolveExternalToken({ token }) {
      if (!token.startsWith('alm_')) return null;
      const [row] = await d1Sql(env.DB).all<{ agent: string }>('SELECT agent FROM access_tokens WHERE token_hash = ? AND revoked_at IS NULL', await sha256(token));
      return row ? { props: { agent: row.agent } satisfies Caller, audience: resource } : null;
    },
  }));
}

export default {
  fetch(request, env, ctx) {
    return oauthProvider(env).fetch(request, env as AppEnv, ctx);
  },

  async scheduled(_event, env) {
    const ports = portsFor(env);
    const steps: [string, () => Promise<unknown>][] = [
      ['prepare', () => prepareWaiting(ports)],
      [
        'dream',
        async () => {
          const force = (await getSetting(ports, 'dream_requested')) === 'yes';
          if (force) await setSetting(ports, 'dream_requested', '');
          return dreamIfDue(ports, { force, until: new Date(Date.now() + DREAM_MINUTES * 60_000) });
        },
      ],
      ['tidy', () => Promise.all([tidyIndex(ports), eraseForgotten(ports)])],
    ];
    if (new Date().getUTCHours() === 9 && new Date().getUTCMinutes() < 2) steps.push(['oauth', () => oauthProvider(env).purgeExpiredData(env as AppEnv)]);
    // One failing step must not stop the others.
    for (const [name, step] of steps) await step().catch((error: unknown) => console.error(`${name} failed`, error));
  },
} satisfies ExportedHandler<Env>;
