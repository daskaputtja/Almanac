import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '../lib/api';
import { formatWhen } from '../lib/format';

/** What went wrong, from the short code Almanac puts in the address after Discord sends people back. */
export const DISCORD_ERRORS: Record<string, string> = {
  unlinked: 'That Discord account isn’t linked to an Almanac account. Sign in with your password, then link Discord in Settings.',
  'needs-password': 'Your two-factor authentication was reset. Sign in with your password to set it up again.',
  taken: 'That Discord account is already linked to another Almanac account.',
  expired: 'That Discord sign-in expired. Try again.',
  cancelled: 'Discord sign-in was cancelled.',
  unavailable: 'Couldn’t reach Discord. Try again in a moment.',
  limited: 'Too many failed attempts. Try again in a few minutes.',
  off: 'Sign-in with Discord isn’t set up.',
  failed: 'Discord sign-in didn’t work. Try again.',
};

/** Read (and remove) the result Discord's round trip left in the address bar. */
export function takeDiscordResult(): { ok: boolean; text: string } | null {
  const params = new URLSearchParams(window.location.search);
  const error = params.get('discord_error');
  const done = params.get('discord');
  if (!error && !done) return null;
  params.delete('discord_error');
  params.delete('discord');
  const query = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`);
  if (error) return { ok: false, text: DISCORD_ERRORS[error] ?? DISCORD_ERRORS.failed! };
  return done === 'linked' ? { ok: true, text: 'Discord linked. You can now sign in with it.' } : null;
}

export function DiscordMark({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={className} fill="currentColor">
      <path d="M20.3 4.4A19.8 19.8 0 0 0 15.4 3l-.6 1.3a18.4 18.4 0 0 0-5.6 0L8.6 3a19.7 19.7 0 0 0-4.9 1.5C.6 9.1-.3 13.6.1 18.1a19.9 19.9 0 0 0 6 3l1.3-2a12.9 12.9 0 0 1-2-1l.5-.4a14.2 14.2 0 0 0 12.2 0l.5.4c-.6.4-1.3.7-2 1l1.3 2a19.8 19.8 0 0 0 6-3c.5-5.2-.8-9.7-3.6-13.7ZM8 15.3c-1.2 0-2.2-1.1-2.2-2.4s1-2.4 2.2-2.4 2.2 1.1 2.2 2.4-1 2.4-2.2 2.4Zm8 0c-1.2 0-2.2-1.1-2.2-2.4s1-2.4 2.2-2.4 2.2 1.1 2.2 2.4-1 2.4-2.2 2.4Z" />
    </svg>
  );
}

const input = 'mt-1 w-full rounded-lg border border-line bg-canvas px-3 py-2 text-sm placeholder:text-ink-faint focus:border-accent-dim focus:outline-none';
const message = (m: { ok: boolean; text: string } | null) => m && <p className={`text-sm ${m.ok ? 'text-ink' : 'text-red-300'}`}>{m.text}</p>;

function Card({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-line bg-panel p-5">
      <h2 className="font-semibold">{title}</h2>
      {description && <p className="mt-1 text-sm text-ink-muted">{description}</p>}
      <div className="mt-4">{children}</div>
    </section>
  );
}

/** Your own account: link or unlink a Discord account to sign in with. */
export function DiscordLinkSection() {
  const [info, setInfo] = useState<{ available: boolean; linked: { name: string } | null } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(takeDiscordResult);

  const load = useCallback(() => {
    api<{ available: boolean; linked: { name: string } | null }>('/api/auth/account/discord').then(setInfo, () => setInfo(null));
  }, []);
  useEffect(load, [load]);

  if (!info || (!info.available && !info.linked)) return result ? <Card title="Sign in with Discord">{message(result)}</Card> : null;

  const link = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setResult(null);
    try {
      const { url } = await api<{ url: string }>('/api/auth/account/discord/link', { method: 'POST', body: { code } });
      window.location.assign(url);
    } catch (err) {
      setResult({ ok: false, text: err instanceof ApiError ? err.message : 'Something went wrong.' });
      setBusy(false);
    }
  };
  const unlink = async () => {
    setBusy(true);
    try {
      await api('/api/auth/account/discord/unlink', { method: 'POST' });
      setResult({ ok: true, text: 'Discord unlinked. Sign in with your password from now on.' });
      load();
    } catch (err) {
      setResult({ ok: false, text: err instanceof ApiError ? err.message : 'Something went wrong.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title="Sign in with Discord"
      description="Use your Discord account instead of your password. Almanac still asks for your two-factor code."
    >
      <div className="space-y-3">
        {info.linked ? (
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="inline-flex items-center gap-2">
              <DiscordMark /> Linked to <strong className="font-medium">{info.linked.name}</strong>
            </span>
            <button type="button" disabled={busy} onClick={() => void unlink()} className="rounded-lg border border-line px-3 py-1.5 hover:border-red-800 hover:text-red-200 disabled:opacity-60">
              Unlink
            </button>
          </div>
        ) : (
          <form onSubmit={link} className="flex flex-wrap items-end gap-3">
            <label className="block">
              <span className="block text-sm font-medium">Code from your authenticator app</span>
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                required
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                placeholder="123456"
                className="mt-1 w-40 rounded-lg border border-line bg-canvas px-3 py-2 font-mono text-sm tracking-widest placeholder:text-ink-faint focus:border-accent-dim focus:outline-none"
              />
            </label>
            <button type="submit" disabled={busy} className="inline-flex items-center gap-2 rounded-lg bg-[#5865F2] px-4 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-60">
              <DiscordMark /> Link Discord
            </button>
          </form>
        )}
        {message(result)}
      </div>
    </Card>
  );
}

interface DiscordSettings {
  configured: boolean;
  clientId: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
  redirectUri: string;
}

/** Admins: the Discord application Almanac signs people in with. */
export function DiscordSettingsSection() {
  const [view, setView] = useState<DiscordSettings | null>(null);
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    api<DiscordSettings>('/api/auth/discord/settings').then((v) => {
      setView(v);
      setClientId(v.clientId ?? '');
    }, () => setView(null));
  }, []);
  if (!view) return null;

  const run = async (action: () => Promise<DiscordSettings>, done: string) => {
    setBusy(true);
    setResult(null);
    try {
      const next = await action();
      setView(next);
      setClientId(next.clientId ?? '');
      setSecret('');
      setResult({ ok: true, text: done });
    } catch (err) {
      setResult({ ok: false, text: err instanceof ApiError ? err.message : 'Something went wrong.' });
    } finally {
      setBusy(false);
    }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(() => api<DiscordSettings>('/api/auth/discord/settings', { method: 'POST', body: { clientId, clientSecret: secret } }), 'Saved. Discord accepted the ID and secret.');
  };

  return (
    <Card
      title="Discord sign-in"
      description="Let people sign in with Discord once they’ve linked it to their Almanac account. Accounts are never created from Discord, and the two-factor code is still needed."
    >
      <ol className="mb-4 list-decimal space-y-1 pl-5 text-sm text-ink-muted">
        <li>
          In the Discord Developer Portal, create an application (or use your bot’s).
        </li>
        <li>
          Under OAuth2, add this redirect:{' '}
          <code className="break-all rounded bg-canvas px-1.5 py-0.5 text-xs text-ink">{view.redirectUri}</code>
          <button type="button" onClick={() => void navigator.clipboard?.writeText(view.redirectUri)} className="ml-2 text-xs text-accent hover:underline">
            Copy
          </button>
        </li>
        <li>Copy the Client ID and Client Secret from the same page into here.</li>
      </ol>
      <form onSubmit={save} className="grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="text-sm font-medium">Client ID</span>
          <input inputMode="numeric" required value={clientId} onChange={(e) => setClientId(e.target.value.trim())} placeholder="123456789012345678" className={input} />
        </label>
        <label className="block">
          <span className="text-sm font-medium">Client secret</span>
          <input
            type="password"
            autoComplete="off"
            required={!view.configured}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={view.configured ? 'Saved. Leave blank to keep it' : ''}
            className={input}
          />
        </label>
        <div className="flex flex-wrap items-center gap-3 sm:col-span-2">
          <button type="submit" disabled={busy} className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-canvas hover:brightness-110 disabled:opacity-60">
            {busy ? 'Checking with Discord…' : 'Save'}
          </button>
          {view.configured && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => api<DiscordSettings>('/api/auth/discord/settings/remove', { method: 'POST' }), 'Turned off. Everyone signs in with their password.')}
              className="rounded-lg border border-line px-4 py-2 text-sm hover:border-red-800 hover:text-red-200 disabled:opacity-60"
            >
              Turn off
            </button>
          )}
          {view.configured && view.updatedAt && (
            <span className="text-xs text-ink-faint">
              On · set by {view.updatedBy ?? 'someone'} {formatWhen(view.updatedAt)}
            </span>
          )}
        </div>
        <div className="sm:col-span-2">{message(result)}</div>
      </form>
    </Card>
  );
}
