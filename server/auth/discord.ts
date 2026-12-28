import { randomBytes } from 'node:crypto';
import type { Database } from '../db/database.js';
import { SettingsStore } from '../db/settings.js';
import { AuthError } from './service.js';

/**
 * "Sign in with Discord": Discord's OAuth tells us which Discord account is
 * signing in, and that account must already be linked to an Almanac account.
 * It stands in for the password only; the Almanac 2FA code is still asked for.
 */

const KEY = 'auth.discord';
const API = 'https://discord.com/api/v10';
const AUTHORIZE = 'https://discord.com/oauth2/authorize';
/** How long someone has to finish on Discord's page. */
const STATE_MS = 10 * 60_000;
const CLIENT_ID_PATTERN = /^[0-9]{15,22}$/;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

interface Stored {
  clientId: string;
  clientSecret: string;
}

export interface DiscordLoginView {
  configured: boolean;
  clientId: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface DiscordIdentity {
  id: string;
  name: string;
}

interface Pending {
  mode: 'login' | 'link';
  /** For linking: the Almanac account that asked. */
  userId: number | null;
  redirectUri: string;
  expires: number;
  /** Who started it (their address), so one visitor can't crowd everyone else out. */
  owner: string;
}

/** Sign-ins in progress per visitor, and in all. Past either, the oldest is dropped. */
const MAX_PENDING_PER_OWNER = 5;
const MAX_PENDING = 1000;

export class DiscordLogin {
  private readonly settings: SettingsStore;
  private readonly pending = new Map<string, Pending>();

  constructor(
    db: Database,
    private readonly fetchImpl: FetchLike = fetch,
  ) {
    this.settings = new SettingsStore(db);
  }

  private stored(): Stored | null {
    const value = this.settings.get<Stored>(KEY)?.value;
    return value?.clientId && value.clientSecret ? value : null;
  }

  configured(): boolean {
    return this.stored() !== null;
  }

  /** What the settings page shows. The secret never leaves the server. */
  view(): DiscordLoginView {
    const row = this.settings.get<Stored>(KEY);
    const stored = this.stored();
    return { configured: Boolean(stored), clientId: stored?.clientId ?? null, updatedBy: row?.updatedBy ?? null, updatedAt: row?.updatedAt ?? null };
  }

  /** Save the Discord application's ID and secret, after checking Discord accepts them. A blank secret keeps the saved one. */
  async update(input: { clientId?: unknown; clientSecret?: unknown }, by: string): Promise<DiscordLoginView> {
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
    const given = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : '';
    if (!CLIENT_ID_PATTERN.test(clientId)) throw new AuthError('The application ID is the long number on the app’s General Information page in Discord.');
    const current = this.stored();
    const clientSecret = given || (current?.clientId === clientId ? current.clientSecret : '');
    if (!clientSecret) throw new AuthError('Paste the client secret from the app’s OAuth2 page in Discord.');
    if (clientSecret.length > 200 || /\s/.test(clientSecret)) throw new AuthError('That doesn’t look like a client secret.');
    await this.checkCredentials(clientId, clientSecret);
    this.settings.set(KEY, { clientId, clientSecret } satisfies Stored, by);
    return this.view();
  }

  remove(): void {
    this.settings.delete(KEY);
    this.pending.clear();
  }

  /** Where to send the browser to sign in or link. Returns Discord's address and the state to keep in a cookie. */
  start(mode: Pending['mode'], redirectUri: string, userId: number | null = null, owner = ''): { url: string; state: string } {
    const stored = this.stored();
    if (!stored) throw new AuthError('Sign-in with Discord isn’t set up.', 404, 'off');
    const now = Date.now();
    for (const [key, p] of this.pending) if (p.expires < now) this.pending.delete(key);
    // Unfinished sign-ins cost nothing to start, so drop old ones rather than refuse new ones.
    const mine = [...this.pending].filter(([, p]) => p.owner === owner);
    for (const [key] of mine.slice(0, Math.max(0, mine.length - MAX_PENDING_PER_OWNER + 1))) this.pending.delete(key);
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);

    const state = randomBytes(24).toString('base64url');
    this.pending.set(state, { mode, userId, redirectUri, expires: now + STATE_MS, owner });
    const url = new URL(AUTHORIZE);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: stored.clientId,
      scope: 'identify',
      state,
      redirect_uri: redirectUri,
      prompt: 'none',
    }).toString();
    return { url: url.toString(), state };
  }

  /**
   * Discord sent the browser back. `cookieState` is what this browser was given
   * at the start, so a link someone else started can't be finished here.
   * Each state works once.
   */
  async finish(query: { code?: string; state?: string; error?: string }, cookieState: string | undefined): Promise<{ mode: Pending['mode']; userId: number | null; identity: DiscordIdentity }> {
    const state = query.state ?? '';
    const pending = this.pending.get(state);
    this.pending.delete(state);
    if (!pending || !cookieState || cookieState !== state || pending.expires < Date.now()) {
      throw new AuthError('That Discord sign-in expired or didn’t start here. Try again.', 401, 'expired');
    }
    if (query.error || !query.code) throw new AuthError('Discord sign-in was cancelled.', 401, 'cancelled');
    const stored = this.stored();
    if (!stored) throw new AuthError('Sign-in with Discord isn’t set up.', 404, 'off');

    const token = await this.exchange(stored, query.code, pending.redirectUri);
    try {
      const identity = await this.identify(token);
      return { mode: pending.mode, userId: pending.userId, identity };
    } finally {
      void this.revoke(stored, token);
    }
  }

  private basic(stored: Stored): string {
    return `Basic ${Buffer.from(`${encodeURIComponent(stored.clientId)}:${encodeURIComponent(stored.clientSecret)}`).toString('base64')}`;
  }

  private async post(path: string, stored: Stored, form: Record<string, string>): Promise<Response> {
    try {
      return await this.fetchImpl(`${API}${path}`, {
        method: 'POST',
        headers: { authorization: this.basic(stored), 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AuthError('Couldn’t reach Discord. Try again in a moment.', 409, 'unavailable');
    }
  }

  private async checkCredentials(clientId: string, clientSecret: string): Promise<void> {
    const res = await this.post('/oauth2/token', { clientId, clientSecret }, { grant_type: 'client_credentials', scope: 'identify' });
    if (res.ok) return;
    const body = (await res.json().catch(() => ({}))) as { error?: unknown };
    if (res.status === 401 || body.error === 'invalid_client') throw new AuthError('Discord didn’t accept that application ID and secret. Check both and try again.');
    throw new AuthError(`Discord answered ${res.status}. Try again in a moment.`, 409);
  }

  private async exchange(stored: Stored, code: string, redirectUri: string): Promise<string> {
    const res = await this.post('/oauth2/token', stored, { grant_type: 'authorization_code', code: code.slice(0, 200), redirect_uri: redirectUri });
    const body = (await res.json().catch(() => ({}))) as { access_token?: unknown };
    if (!res.ok || typeof body.access_token !== 'string') throw new AuthError('Discord didn’t confirm the sign-in. Try again.', 401, 'failed');
    return body.access_token;
  }

  private async identify(token: string): Promise<DiscordIdentity> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${API}/users/@me`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AuthError('Couldn’t reach Discord. Try again in a moment.', 409, 'unavailable');
    }
    const user = (await res.json().catch(() => ({}))) as { id?: unknown; username?: unknown; global_name?: unknown };
    if (!res.ok || typeof user.id !== 'string' || !/^[0-9]{15,22}$/.test(user.id)) throw new AuthError('Discord didn’t say who you are. Try again.', 401, 'failed');
    const name = (typeof user.global_name === 'string' && user.global_name) || (typeof user.username === 'string' && user.username) || 'Discord user';
    return { id: user.id, name: name.slice(0, 64) };
  }

  /** We only needed to know who it was; don't leave a working token behind. */
  private async revoke(stored: Stored, token: string): Promise<void> {
    await this.post('/oauth2/token/revoke', stored, { token, token_type_hint: 'access_token' }).catch(() => {});
  }
}
