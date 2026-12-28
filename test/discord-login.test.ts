import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordLogin, type FetchLike } from '../server/auth/discord.js';
import { createAuth } from '../server/auth/routes.js';
import { AuthService } from '../server/auth/service.js';
import { codeAt, currentStep } from '../server/auth/totp.js';
import { openDatabase } from '../server/db/database.js';

const PASSWORD = 'a very good passphrase';
const CLIENT_ID = '123456789012345678';
const ALEX_DISCORD = '111111111111111111';
const SAM_DISCORD = '222222222222222222';

/** Stands in for discord.com. A code "code-<discord id>" signs in as that Discord user. */
function fakeDiscord() {
  const calls: { url: string; body: string; auth: string | null }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = String(init?.body ?? '');
    const headers = new Headers(init?.headers);
    calls.push({ url, body, auth: headers.get('authorization') });
    const form = new URLSearchParams(body);
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
    const goodClient = headers.get('authorization') === `Basic ${Buffer.from(`${CLIENT_ID}:good-secret`).toString('base64')}`;
    if (url.endsWith('/oauth2/token/revoke')) return json(200, {});
    if (url.endsWith('/oauth2/token')) {
      if (!goodClient) return json(401, { error: 'invalid_client' });
      if (form.get('grant_type') === 'client_credentials') return json(200, { access_token: 'app', token_type: 'Bearer' });
      if (form.get('redirect_uri') !== 'http://almanac.test/api/auth/discord/callback') return json(400, { error: 'invalid_grant' });
      const code = form.get('code') ?? '';
      return code.startsWith('code-') ? json(200, { access_token: `tok-${code.slice(5)}`, token_type: 'Bearer' }) : json(400, { error: 'invalid_grant' });
    }
    if (url.endsWith('/users/@me')) {
      const token = headers.get('authorization')?.replace(/^Bearer tok-/, '');
      return token ? json(200, { id: token, username: `user${token.slice(0, 3)}`, global_name: token === ALEX_DISCORD ? 'Alex D' : null }) : json(401, {});
    }
    return json(404, {});
  };
  return { fetchImpl, calls };
}

/** A browser: keeps every cookie, follows nothing. */
function browser(app: Hono) {
  const jar = new Map<string, string>();
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`http://almanac.test${path}`, {
      method,
      headers: {
        Host: 'almanac.test',
        ...(method !== 'GET' ? { 'X-Almanac': '1', 'Content-Type': 'application/json' } : {}),
        ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const set of res.headers.getSetCookie()) {
      const [pair] = set.split(';');
      const [name, value] = pair!.split('=') as [string, string];
      if (!value || /Max-Age=0/i.test(set)) jar.delete(name);
      else jar.set(name, value);
    }
    const json = res.headers.get('content-type')?.includes('json') ? ((await res.json()) as Record<string, unknown>) : null;
    return { status: res.status, json, location: res.headers.get('location') ?? '' };
  };
  return {
    get: (path: string) => request('GET', path),
    post: (path: string, body: unknown = {}) => request('POST', path, body),
    jar,
  };
}

let now = Date.UTC(2026, 11, 24, 12, 0, 0);
/** Each 2FA code can be used once, so move the clock on a step between uses. */
const nextCode = (secret: string) => {
  now += 30_000;
  vi.setSystemTime(now);
  return codeAt(secret, currentStep());
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

async function setUp() {
  const db = openDatabase(':memory:');
  const auth = new AuthService(db);
  const discordApi = fakeDiscord();
  const discord = new DiscordLogin(db, discordApi.fetchImpl);
  const { routes, csrf } = createAuth(auth, { trustProxy: false, secureCookies: 'auto' }, discord);
  const app = new Hono();
  app.use('/api/*', csrf);
  app.route('/api/auth', routes);

  // An admin, alex, fully signed in with 2FA.
  const alex = browser(app);
  expect((await alex.post('/api/auth/setup', { setupCode: auth.setupCode, username: 'alex', password: PASSWORD })).status).toBe(200);
  const secret = (await alex.get('/api/auth/enroll')).json!.secret as string;
  expect((await alex.post('/api/auth/enroll', { code: nextCode(secret) })).status).toBe(200);
  return { db, auth, discord, discordApi, app, alex, secret };
}

/** Go to Discord and come back as `discordId`. */
async function roundTrip(b: ReturnType<typeof browser>, startUrl: string, discordId: string) {
  const state = new URL(startUrl).searchParams.get('state')!;
  return b.get(`/api/auth/discord/callback?code=code-${discordId}&state=${encodeURIComponent(state)}`);
}

async function configure(env: Awaited<ReturnType<typeof setUp>>) {
  const res = await env.alex.post('/api/auth/discord/settings', { clientId: CLIENT_ID, clientSecret: 'good-secret' });
  expect(res.status).toBe(200);
}

async function link(env: Awaited<ReturnType<typeof setUp>>, discordId = ALEX_DISCORD) {
  const start = await env.alex.post('/api/auth/account/discord/link', { code: nextCode(env.secret) });
  expect(start.status).toBe(200);
  return roundTrip(env.alex, start.json!.url as string, discordId);
}

describe('Discord sign-in settings', () => {
  it('is off until an admin saves a working application', async () => {
    const env = await setUp();
    const visitor = browser(env.app);
    expect((await visitor.get('/api/auth/state')).json!.discordLogin).toBe(false);
    expect((await visitor.get('/api/auth/discord/login')).location).toBe('/?discord_error=off');
    expect((await visitor.get('/api/auth/discord/settings')).status).toBe(401);

    const bad = await env.alex.post('/api/auth/discord/settings', { clientId: CLIENT_ID, clientSecret: 'wrong' });
    expect(bad.status).toBe(400);
    expect(bad.json!.error).toMatch(/didn’t accept/);
    expect((await env.alex.post('/api/auth/discord/settings', { clientId: 'abc', clientSecret: 'good-secret' })).status).toBe(400);

    await configure(env);
    const view = await env.alex.get('/api/auth/discord/settings');
    expect(view.json).toMatchObject({ configured: true, clientId: CLIENT_ID, redirectUri: 'http://almanac.test/api/auth/discord/callback' });
    expect(JSON.stringify(view.json)).not.toContain('good-secret');
    expect((await visitor.get('/api/auth/state')).json!.discordLogin).toBe(true);

    // A blank secret keeps the saved one.
    expect((await env.alex.post('/api/auth/discord/settings', { clientId: CLIENT_ID, clientSecret: '' })).status).toBe(200);
    expect((await env.alex.post('/api/auth/discord/settings/remove')).json!.configured).toBe(false);
  });
});

describe('linking Discord', () => {
  it('needs a 2FA code, then links the Discord account that comes back', async () => {
    const env = await setUp();
    await configure(env);
    expect((await env.alex.post('/api/auth/account/discord/link', { code: '000000' })).status).toBe(401);

    const start = await env.alex.post('/api/auth/account/discord/link', { code: nextCode(env.secret) });
    const url = new URL(start.json!.url as string);
    expect(url.origin + url.pathname).toBe('https://discord.com/oauth2/authorize');
    expect(url.searchParams.get('scope')).toBe('identify');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('redirect_uri')).toBe('http://almanac.test/api/auth/discord/callback');

    const back = await roundTrip(env.alex, url.toString(), ALEX_DISCORD);
    expect(back.status).toBe(302);
    expect(back.location).toBe('/settings?discord=linked');
    expect((await env.alex.get('/api/auth/account/discord')).json).toEqual({ available: true, linked: { name: 'Alex D' } });
    expect(env.auth.accounts()[0]!.discordName).toBe('Alex D');
    // Almanac only needed to know who it was: the Discord token is revoked straight away.
    expect(env.discordApi.calls.some((c) => c.url.endsWith('/oauth2/token/revoke') && c.body.includes(`tok-${ALEX_DISCORD}`))).toBe(true);
  });

  it('refuses a Discord account linked to someone else', async () => {
    const env = await setUp();
    await configure(env);
    const sam = await env.auth.createUser('sam', PASSWORD, 'mod');
    env.auth.linkDiscord(sam.id, SAM_DISCORD, 'Sam');
    expect((await link(env, SAM_DISCORD)).location).toBe('/settings?discord_error=taken');
    expect(env.auth.discordOf(1)).toBeNull();
  });

  it('can’t be finished by another browser or after signing out', async () => {
    const env = await setUp();
    await configure(env);
    const start = await env.alex.post('/api/auth/account/discord/link', { code: nextCode(env.secret) });
    // Someone else is sent the link: their browser doesn't hold the state cookie.
    const other = browser(env.app);
    expect((await roundTrip(other, start.json!.url as string, SAM_DISCORD)).location).toBe('/?discord_error=expired');
    // The state was used up by that attempt, so it doesn't work afterwards either.
    expect((await roundTrip(env.alex, start.json!.url as string, ALEX_DISCORD)).location).toMatch(/discord_error=expired/);

    const again = await env.alex.post('/api/auth/account/discord/link', { code: nextCode(env.secret) });
    await env.alex.post('/api/auth/logout');
    expect((await roundTrip(env.alex, again.json!.url as string, ALEX_DISCORD)).location).toBe('/settings?discord_error=expired');
    expect(env.auth.discordOf(1)).toBeNull();
  });

  it('can be unlinked by the account or by an admin', async () => {
    const env = await setUp();
    await configure(env);
    await link(env);
    expect((await env.alex.post('/api/auth/account/discord/unlink')).status).toBe(200);
    expect(env.auth.discordOf(1)).toBeNull();

    await link(env);
    expect((await env.alex.post('/api/auth/accounts/1/unlink-discord', { code: '000000' })).status).toBe(401);
    expect((await env.alex.post('/api/auth/accounts/1/unlink-discord', { code: nextCode(env.secret) })).status).toBe(200);
    expect(env.auth.discordOf(1)).toBeNull();
  });
});

describe('signing in with Discord', () => {
  it('replaces the password only: the 2FA code is still needed', async () => {
    const env = await setUp();
    await configure(env);
    await link(env);

    const b = browser(env.app);
    const start = await b.get('/api/auth/discord/login');
    expect(start.status).toBe(302);
    expect(start.location).toMatch(/^https:\/\/discord\.com\/oauth2\/authorize\?/);
    expect(b.jar.has('almanac_discord')).toBe(true);

    const back = await roundTrip(b, start.location, ALEX_DISCORD);
    expect(back.location).toBe('/');
    expect(b.jar.has('almanac_discord')).toBe(false);
    expect((await b.get('/api/auth/state')).json).toMatchObject({ stage: 'totp', user: { username: 'alex' }, permissions: [] });

    expect((await b.post('/api/auth/verify', { code: nextCode(env.secret) })).status).toBe(200);
    expect((await b.get('/api/auth/state')).json).toMatchObject({ stage: 'full' });
  });

  it('turns away Discord accounts that aren’t linked', async () => {
    const env = await setUp();
    await configure(env);
    const b = browser(env.app);
    const start = await b.get('/api/auth/discord/login');
    expect((await roundTrip(b, start.location, SAM_DISCORD)).location).toBe('/?discord_error=unlinked');
    expect((await b.get('/api/auth/state')).json!.stage).toBeNull();
  });

  it('won’t let Discord alone set up 2FA again after a reset', async () => {
    const env = await setUp();
    await configure(env);
    await link(env);
    env.auth.resetTwoFactor('alex');
    const b = browser(env.app);
    const start = await b.get('/api/auth/discord/login');
    expect((await roundTrip(b, start.location, ALEX_DISCORD)).location).toBe('/?discord_error=needs-password');
    expect((await b.get('/api/auth/state')).json!.stage).toBeNull();
  });

  it('handles a cancel on Discord’s page and a reused or made-up state', async () => {
    const env = await setUp();
    await configure(env);
    await link(env);
    const b = browser(env.app);
    const start = await b.get('/api/auth/discord/login');
    const state = new URL(start.location).searchParams.get('state')!;
    expect((await b.get(`/api/auth/discord/callback?error=access_denied&state=${state}`)).location).toBe('/?discord_error=cancelled');
    expect((await b.get(`/api/auth/discord/callback?code=code-${ALEX_DISCORD}&state=${state}`)).location).toBe('/?discord_error=expired');
    expect((await b.get(`/api/auth/discord/callback?code=code-${ALEX_DISCORD}&state=made-up`)).location).toBe('/?discord_error=expired');
    expect((await b.get('/api/auth/state')).json!.stage).toBeNull();
  });
});

describe('sign-ins in progress', () => {
  it('one visitor starting lots of sign-ins can’t block anyone else', async () => {
    const env = await setUp();
    await configure(env);
    await link(env);
    // Someone hammers the start link; their old attempts are dropped, nobody else's.
    for (let i = 0; i < 1200; i++) env.discord.start('login', 'http://almanac.test/api/auth/discord/callback', null, '203.0.113.9');
    const b = browser(env.app);
    const start = await b.get('/api/auth/discord/login');
    expect(start.location).toMatch(/^https:\/\/discord\.com\//);
    expect((await roundTrip(b, start.location, ALEX_DISCORD)).location).toBe('/');

    // A visitor's own oldest attempt goes once they have too many open.
    const first = env.discord.start('login', 'http://almanac.test/api/auth/discord/callback', null, '198.51.100.7');
    for (let i = 0; i < 5; i++) env.discord.start('login', 'http://almanac.test/api/auth/discord/callback', null, '198.51.100.7');
    await expect(env.discord.finish({ code: `code-${ALEX_DISCORD}`, state: first.state }, first.state)).rejects.toMatchObject({ code: 'expired' });
  });
});
