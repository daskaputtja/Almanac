import { type Context, Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import QRCode from 'qrcode';
import { type Permission, can, isRole, permissionsFor } from '../../shared/permissions.js';
import { type ProxyOptions, clientIp, limitKey } from './clientIp.js';
import { FailureLimiter } from './rateLimit.js';
import type { DiscordLogin } from './discord.js';
import { AuthError, type AuthService, type ClientInfo, type Session } from './service.js';
import { otpauthUrl } from './totp.js';

export const SESSION_COOKIE = 'almanac_session';
/** Ties a Discord sign-in to the browser that started it. */
export const DISCORD_STATE_COOKIE = 'almanac_discord';
const DISCORD_COOKIE_PATH = '/api/auth/';
/** Every request that changes something must carry this header. Browsers won't let another site add it. */
export const CSRF_HEADER = 'x-almanac';

export interface AuthOptions extends ProxyOptions {
  /** `auto` marks cookies Secure when the request came over HTTPS. */
  secureCookies: 'auto' | 'always' | 'never';
}

export type AuthEnv = { Variables: { session: Session; token: string } };
type Env = AuthEnv;

/** Refuse with 403 unless the signed-in account's role has `permission`. Use after requireSession. */
export function requirePermission(permission: Permission): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    if (!can(c.get('session').user.role, permission)) return c.json({ error: 'Your account doesn’t have access to this.' }, 403);
    return next();
  };
}

/** Pending sign-ins live 10 minutes; full sessions 30 days. The cookie lasts as long. */
const COOKIE_MAX_AGE = { pending: 10 * 60, full: 30 * 86_400 };

export function createAuth(auth: AuthService, options: AuthOptions, discord?: DiscordLogin) {
  // Wrong passwords and codes: per IP address and per username.
  const ipFailures = new FailureLimiter(20, 15 * 60_000);
  const userFailures = new FailureLimiter(10, 15 * 60_000);

  const client = (c: Context): ClientInfo => {
    const ip = clientIp(c, options);
    return { ip, userAgent: c.req.header('user-agent') ?? null };
  };

  /**
   * The phone app sends its sign-in as "Authorization: Bearer <token>" and says
   * so with "X-Almanac-Client: app"; the website uses the cookie.
   */
  const bearer = (c: Context) => {
    const header = c.req.header('authorization') ?? '';
    return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() || undefined : undefined;
  };
  const tokenOf = (c: Context) => getCookie(c, SESSION_COOKIE) ?? bearer(c);
  const isApp = (c: Context) => c.req.header('x-almanac-client') === 'app';
  /** Hand the app its token in the reply (it can't read the cookie); the website gets the cookie. */
  const issue = (c: Context, token: string, full: boolean) => {
    if (isApp(c)) return { token };
    setSessionCookie(c, token, full);
    return {};
  };

  const isHttps = (c: Context) => {
    if (options.secureCookies === 'always') return true;
    if (options.secureCookies === 'never') return false;
    if (options.trustProxy && c.req.header('x-forwarded-proto')?.split(',')[0]?.trim() === 'https') return true;
    return new URL(c.req.url).protocol === 'https:';
  };

  const setSessionCookie = (c: Context, token: string, full: boolean) =>
    setCookie(c, SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: isHttps(c),
      path: '/',
      maxAge: full ? COOKIE_MAX_AGE.full : COOKIE_MAX_AGE.pending,
    });

  /** Refuse with 429 if this IP (or username) has failed too often. */
  // The same name however it's typed, so " admin" doesn't get its own allowance.
  const nameKey = (username: string) => username.trim().toLowerCase();
  const checkLimits = (c: Context, username?: string) => {
    const ip = limitKey(client(c).ip);
    const wait = Math.max(ipFailures.retryAfter(ip), username ? userFailures.retryAfter(nameKey(username)) : 0);
    if (wait > 0) {
      c.header('Retry-After', String(wait));
      throw new AuthError(`Too many failed attempts. Try again in ${Math.ceil(wait / 60)} minute${wait > 60 ? 's' : ''}.`, 429);
    }
  };
  const recordFailure = (c: Context, username?: string) => {
    ipFailures.fail(limitKey(client(c).ip));
    if (username) userFailures.fail(nameKey(username));
  };

  const body = async <T,>(c: Context): Promise<Partial<T>> => {
    try {
      return (await c.req.json()) as Partial<T>;
    } catch {
      return {};
    }
  };
  const str = (value: unknown) => (typeof value === 'string' ? value : '');

  /**
   * Cross-site request protection for anything that changes state: the custom
   * header can't be sent by another site without a CORS preflight (which we
   * never approve), and if the browser says where the request came from, it
   * must be this site.
   */
  const csrf: MiddlewareHandler = async (c, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
    // The app's token travels in a header that another website can't make a browser
    // send, so cross-site forgery doesn't apply to it.
    if (bearer(c) && !getCookie(c, SESSION_COOKIE)) return next();
    // Either custom header works: a browser won't send one to another site without asking it first.
    if (c.req.header(CSRF_HEADER) !== '1' && !isApp(c)) return c.json({ error: 'Missing request header.' }, 403);
    const origin = c.req.header('origin');
    if (origin) {
      const host = (options.trustProxy && c.req.header('x-forwarded-host')) || c.req.header('host');
      try {
        if (new URL(origin).host !== host) return c.json({ error: 'Cross-site request refused.' }, 403);
      } catch {
        return c.json({ error: 'Cross-site request refused.' }, 403);
      }
    }
    return next();
  };

  /** Every API route except health and sign-in needs a full session. */
  const requireSession: MiddlewareHandler<Env> = async (c, next) => {
    const token = tokenOf(c);
    const session = auth.getSession(token);
    if (!session || session.stage !== 'full') return c.json({ error: 'Sign in required.' }, 401);
    c.set('session', session);
    c.set('token', token!);
    return next();
  };

  const routes = new Hono<Env>();

  routes.onError((err, c) => {
    if (err instanceof AuthError) return c.json({ error: err.message }, err.status);
    console.error(err);
    return c.json({ error: 'Something went wrong.' }, 500);
  });

  routes.get('/state', (c) => {
    const session = auth.getSession(tokenOf(c));
    return c.json({
      setupRequired: !auth.hasUsers(),
      stage: session?.stage ?? null,
      user: session ? { username: session.user.username } : null,
      role: session?.stage === 'full' ? session.user.role : null,
      permissions: session?.stage === 'full' ? permissionsFor(session.user.role) : [],
      recoveryCodesLeft: session?.stage === 'full' ? auth.recoveryCodesLeft(session.user.id) : null,
      discordLogin: Boolean(discord?.configured()),
    });
  });

  routes.post('/setup', async (c) => {
    checkLimits(c);
    const { setupCode, username, password } = await body<{ setupCode: string; username: string; password: string }>(c);
    try {
      const token = await auth.setup(str(setupCode), str(username), str(password), client(c));
      setSessionCookie(c, token, false);
      return c.json({ next: 'enroll' });
    } catch (err) {
      if (err instanceof AuthError && err.status === 403) recordFailure(c);
      throw err;
    }
  });

  routes.post('/login', async (c) => {
    const { username, password } = await body<{ username: string; password: string }>(c);
    checkLimits(c, str(username));
    try {
      const { token, stage } = await auth.login(str(username), str(password), client(c), isApp(c) ? 'app' : 'web');
      return c.json({ next: stage, ...issue(c, token, false) });
    } catch (err) {
      if (err instanceof AuthError && err.status === 401) recordFailure(c, str(username));
      throw err;
    }
  });

  routes.get('/enroll', async (c) => {
    const token = tokenOf(c) ?? '';
    const secret = auth.enrollmentSecret(token);
    const session = auth.getSession(token)!;
    const url = otpauthUrl(secret, session.user.username);
    const qrSvg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    c.header('Cache-Control', 'no-store');
    return c.json({ secret, otpauthUrl: url, qrSvg });
  });

  routes.post('/enroll', async (c) => {
    checkLimits(c);
    const { code } = await body<{ code: string }>(c);
    try {
      const result = auth.confirmEnrollment(tokenOf(c) ?? '', str(code), client(c));
      c.header('Cache-Control', 'no-store');
      return c.json({ recoveryCodes: result.recoveryCodes, ...issue(c, result.token, true) });
    } catch (err) {
      if (err instanceof AuthError && err.status === 401) recordFailure(c);
      throw err;
    }
  });

  routes.post('/verify', async (c) => {
    checkLimits(c);
    const { code, recoveryCode } = await body<{ code: string; recoveryCode: string }>(c);
    try {
      const result = auth.verifySecondFactor(tokenOf(c) ?? '', { code: str(code), recoveryCode: str(recoveryCode) }, client(c));
      return c.json({ ok: true, usedRecoveryCode: result.usedRecoveryCode, ...issue(c, result.token, true) });
    } catch (err) {
      if (err instanceof AuthError && err.status === 401) recordFailure(c);
      throw err;
    }
  });

  routes.post('/logout', (c) => {
    auth.logout(tokenOf(c));
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // ----- Sign in with Discord -----

  /** This site's address as the browser sees it; Discord sends people back here. */
  const callbackUrl = (c: Context) => {
    const host = (options.trustProxy && c.req.header('x-forwarded-host')?.split(',')[0]?.trim()) || c.req.header('host') || new URL(c.req.url).host;
    return `${isHttps(c) ? 'https' : 'http'}://${host}/api/auth/discord/callback`;
  };
  const setDiscordState = (c: Context, state: string) =>
    setCookie(c, DISCORD_STATE_COOKIE, state, { httpOnly: true, sameSite: 'Lax', secure: isHttps(c), path: DISCORD_COOKIE_PATH, maxAge: 10 * 60 });
  const codeOf = (err: unknown) => (err instanceof AuthError && err.code) || (err instanceof AuthError && err.status === 429 ? 'limited' : 'failed');

  // A link, not a form: the browser goes to Discord and comes back to the callback.
  routes.get('/discord/login', (c) => {
    try {
      checkLimits(c);
      if (!discord) throw new AuthError('Sign-in with Discord isn’t set up.', 404, 'off');
      const { url, state } = discord.start('login', callbackUrl(c), null, limitKey(client(c).ip));
      setDiscordState(c, state);
      return c.redirect(url, 302);
    } catch (err) {
      return c.redirect(`/?discord_error=${codeOf(err)}`, 302);
    }
  });

  routes.get('/discord/callback', async (c) => {
    const cookieState = getCookie(c, DISCORD_STATE_COOKIE);
    deleteCookie(c, DISCORD_STATE_COOKIE, { path: DISCORD_COOKIE_PATH });
    let mode: 'login' | 'link' = 'login';
    try {
      checkLimits(c);
      if (!discord) throw new AuthError('Sign-in with Discord isn’t set up.', 404, 'off');
      const result = await discord.finish({ code: c.req.query('code'), state: c.req.query('state'), error: c.req.query('error') }, cookieState);
      mode = result.mode;
      if (result.mode === 'link') {
        // Only the account that asked, still signed in on this browser, can finish linking.
        const session = auth.getSession(tokenOf(c));
        if (!session || session.stage !== 'full' || session.user.id !== result.userId) throw new AuthError('Sign in again, then link Discord.', 401, 'expired');
        auth.linkDiscord(session.user.id, result.identity.id, result.identity.name);
        return c.redirect('/settings?discord=linked', 302);
      }
      const { token } = auth.loginWithDiscord(result.identity.id, result.identity.name, client(c));
      setSessionCookie(c, token, false);
      return c.redirect('/', 302);
    } catch (err) {
      if (err instanceof AuthError && err.status === 401 && err.code !== 'cancelled') recordFailure(c);
      if (!(err instanceof AuthError)) console.error(err);
      return c.redirect(`${mode === 'link' ? '/settings' : '/'}?discord_error=${codeOf(err)}`, 302);
    }
  });

  // Account settings: signed in only.
  routes.use('/account/*', requireSession);

  routes.get('/account/discord', (c) =>
    c.json({ available: Boolean(discord?.configured()), linked: auth.discordOf(c.get('session').user.id) }),
  );

  // Linking adds a way in, so it needs a 2FA code, like changing the password.
  routes.post('/account/discord/link', async (c) => {
    checkLimits(c);
    if (!discord?.configured()) throw new AuthError('Sign-in with Discord isn’t set up. An admin can turn it on in Settings.', 404);
    const { code } = await body<{ code: string }>(c);
    const session = c.get('session');
    try {
      auth.confirmWithCode(session.user.id, str(code));
    } catch (err) {
      if (err instanceof AuthError && err.status === 401) recordFailure(c);
      throw err;
    }
    const { url, state } = discord.start('link', callbackUrl(c), session.user.id, limitKey(client(c).ip));
    setDiscordState(c, state);
    return c.json({ url });
  });

  routes.post('/account/discord/unlink', (c) => {
    auth.unlinkDiscord(c.get('session').user.id);
    return c.json({ ok: true });
  });

  // The Discord application Almanac signs in with: admins only.
  routes.use('/discord/settings', requireSession, requirePermission('manageAccounts'));
  routes.use('/discord/settings/*', requireSession, requirePermission('manageAccounts'));
  const discordView = (c: Context) => ({ ...(discord?.view() ?? { configured: false, clientId: null, updatedBy: null, updatedAt: null }), redirectUri: callbackUrl(c) });
  routes.get('/discord/settings', (c) => c.json(discordView(c)));
  routes.post('/discord/settings', async (c) => {
    if (!discord) throw new AuthError('Not available.', 404);
    const input = await body<{ clientId: string; clientSecret: string }>(c);
    await discord.update(input, c.get('session').user.username);
    return c.json(discordView(c));
  });
  routes.post('/discord/settings/remove', (c) => {
    discord?.remove();
    return c.json(discordView(c));
  });

  routes.get('/account/sessions', (c) => {
    const session = c.get('session');
    return c.json({ sessions: auth.sessions(session.user.id, session.publicId) });
  });

  routes.delete('/account/sessions/:id', (c) => {
    auth.revokeSession(c.get('session').user.id, c.req.param('id'));
    return c.json({ ok: true });
  });

  routes.post('/account/password', async (c) => {
    checkLimits(c);
    const { currentPassword, newPassword, code } = await body<{ currentPassword: string; newPassword: string; code: string }>(c);
    const session = c.get('session');
    try {
      await auth.changePassword(session.user.id, session.publicId, str(currentPassword), str(newPassword), str(code));
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof AuthError && err.status === 401) recordFailure(c);
      throw err;
    }
  });

  routes.post('/account/recovery-codes', async (c) => {
    checkLimits(c);
    const { code } = await body<{ code: string }>(c);
    try {
      const codes = auth.regenerateRecoveryCodes(c.get('session').user.id, str(code));
      c.header('Cache-Control', 'no-store');
      return c.json({ recoveryCodes: codes });
    } catch (err) {
      if (err instanceof AuthError && err.status === 401) recordFailure(c);
      throw err;
    }
  });

  // Managing accounts: admins only, and each change needs the admin's own 2FA code.
  routes.use('/accounts/*', requireSession, requirePermission('manageAccounts'));
  routes.use('/accounts', requireSession, requirePermission('manageAccounts'));

  routes.get('/accounts', (c) => c.json({ accounts: auth.accounts(), currentId: c.get('session').user.id }));

  const confirmed = async (c: Context<Env>) => {
    checkLimits(c);
    const input = await body<{ code: string; username: string; password: string; role: string }>(c);
    try {
      auth.confirmWithCode(c.get('session').user.id, str(input.code));
    } catch (err) {
      if (err instanceof AuthError && err.status === 401) recordFailure(c);
      throw err;
    }
    return input;
  };
  const targetId = (c: Context<Env>) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id)) throw new AuthError('No such account.', 404);
    return id;
  };

  routes.post('/accounts', async (c) => {
    const { username, password, role } = await confirmed(c);
    if (!isRole(role)) throw new AuthError('Choose a role.');
    const account = await auth.addAccount(str(username), str(password), role);
    return c.json({ account }, 201);
  });

  routes.post('/accounts/:id/role', async (c) => {
    const { role } = await confirmed(c);
    if (!isRole(role)) throw new AuthError('Choose a role.');
    auth.setRole(c.get('session').user.id, targetId(c), role);
    return c.json({ ok: true });
  });

  routes.post('/accounts/:id/reset-2fa', async (c) => {
    await confirmed(c);
    auth.resetTwoFactorById(targetId(c));
    return c.json({ ok: true });
  });

  routes.post('/accounts/:id/password', async (c) => {
    const { password } = await confirmed(c);
    await auth.resetPasswordById(targetId(c), str(password));
    return c.json({ ok: true });
  });

  routes.post('/accounts/:id/unlink-discord', async (c) => {
    await confirmed(c);
    const id = targetId(c);
    if (!auth.accounts().some((a) => a.id === id)) throw new AuthError('No such account.', 404);
    auth.unlinkDiscord(id);
    return c.json({ ok: true });
  });

  routes.post('/accounts/:id/delete', async (c) => {
    await confirmed(c);
    auth.deleteAccount(c.get('session').user.id, targetId(c));
    return c.json({ ok: true });
  });

  return { routes, csrf, requireSession };
}
