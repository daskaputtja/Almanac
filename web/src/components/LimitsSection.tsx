import { type FormEvent, useEffect, useState } from 'react';
import { DOWNLOAD_PERIODS, DOWNLOAD_PERIOD_LABELS, STREAM_BREAK_MINUTES, type DownloadPeriod, type LimitsView } from '../../../shared/limits';
import { ApiError, api } from '../lib/api';
import { formatWhen } from '../lib/format';

const input = 'rounded-lg border border-line bg-canvas px-3 py-2 text-sm placeholder:text-ink-faint focus:border-accent-dim focus:outline-none';
const primary = 'rounded-lg bg-accent px-3 py-1.5 text-sm font-semibold text-canvas hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-50';
const secondary = 'rounded-lg border border-line px-3 py-1.5 text-sm hover:border-accent-dim disabled:opacity-50';

/** Settings → Stream and download limits. Admins only. */
export function LimitsSection() {
  const [view, setView] = useState<LimitsView | null>(null);
  const [key, setKey] = useState('');
  const [hours, setHours] = useState('0');
  const [streamMessage, setStreamMessage] = useState('');
  const [gb, setGb] = useState('0');
  const [period, setPeriod] = useState<DownloadPeriod>('month');
  const [downloadMessage, setDownloadMessage] = useState('');
  const [exempt, setExempt] = useState<string[]>([]);
  const [adding, setAdding] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const load = (v: LimitsView) => {
    setView(v);
    setHours(String(Math.round((v.settings.streamMaxMinutes / 60) * 100) / 100));
    setStreamMessage(v.settings.streamMessage);
    setGb(String(v.settings.downloadLimitGb));
    setPeriod(v.settings.downloadPeriod);
    setDownloadMessage(v.settings.downloadMessage);
    setExempt(v.settings.exemptUserIds);
  };

  useEffect(() => {
    api<LimitsView>('/api/limits').then(load).catch(() => {});
  }, []);

  const save = async (body: Record<string, unknown>, done = 'Saved.') => {
    setBusy(true);
    setMessage(null);
    try {
      load(await api<LimitsView>('/api/limits', { method: 'POST', body }));
      setMessage({ ok: true, text: done });
      return true;
    } catch (err) {
      setMessage({ ok: false, text: err instanceof ApiError ? err.message : 'Couldn’t save.' });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const minutes = Math.round(Number(hours) * 60);
    if (!Number.isFinite(minutes) || minutes < 0) return setMessage({ ok: false, text: 'Set the stream limit in hours, or 0 to turn it off.' });
    await save({ streamMaxMinutes: minutes, streamMessage, downloadLimitGb: Number(gb), downloadPeriod: period, downloadMessage, exemptUserIds: exempt });
  };

  const saveKey = async () => {
    if (await save({ key: key.trim() }, 'Key saved. Silo accepted it, and it can end streams and cancel downloads.')) setKey('');
  };

  const test = async () => {
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ ok: boolean; message: string }>('/api/limits/test', { method: 'POST' });
      setMessage({ ok: r.ok, text: r.message });
    } finally {
      setBusy(false);
    }
  };

  if (!view) return null;
  const s = view.settings;
  const names = new Map(view.users.map((u) => [u.id, u.name]));
  const active = s.streamMaxMinutes > 0 || s.downloadLimitGb > 0;

  return (
    <section className="rounded-xl border border-line bg-panel p-5">
      <h2 className="font-semibold">Stream and download limits</h2>
      <p className="mt-1 text-sm text-ink-muted">
        Almanac ends streams that run too long and cancels downloads that take someone past their limit. It does this with a second Silo key, separate from the
        read-only one it uses for everything else. Each action is listed below and posted to the staff Discord channel.
      </p>

      {view.problem && <p className="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">{view.problem}</p>}

      <div className="mt-4 rounded-lg border border-line bg-canvas/40 p-3">
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <input
            type="checkbox"
            checked={s.watchOnly}
            disabled={busy}
            onChange={(e) => void save({ watchOnly: e.target.checked }, e.target.checked ? 'Watch-only: Almanac will only record what it would do.' : 'Limits are on: Almanac will end streams and cancel downloads.')}
            className="mt-0.5 h-4 w-4 accent-[var(--color-accent)]"
          />
          <span>
            <span className="font-medium">Watch only</span>
            <span className="block text-xs text-ink-faint">
              Record what Almanac would have done without changing anything in Silo. Leave this on for a few days and check the list below before letting it act.
            </span>
          </span>
        </label>
        {!s.watchOnly && active && <p className="mt-2 text-xs font-medium text-amber-200">Limits are on: Almanac ends streams and cancels downloads in Silo.</p>}
      </div>

      <form onSubmit={submit} className="mt-4 space-y-5">
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Stream limit</legend>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            End a stream after
            <input type="number" min={0} step={0.25} value={hours} onChange={(e) => setHours(e.target.value)} className={`${input} w-24`} aria-label="Hours" />
            hours of watching without a break (0 is off)
          </label>
          <p className="text-xs text-ink-faint">
            Counted per person and device. Breaks under {STREAM_BREAK_MINUTES} minutes don’t count, so autoplaying episodes add up. Someone who starts again straight
            away is stopped again until they’ve had a {STREAM_BREAK_MINUTES}-minute break.
          </p>
          <label className="block text-sm">
            <span className="text-ink-muted">Message shown on their player</span>
            <textarea value={streamMessage} onChange={(e) => setStreamMessage(e.target.value)} maxLength={1024} rows={2} className={`${input} mt-1 w-full`} />
          </label>
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Download limit</legend>
          <label className="flex flex-wrap items-center gap-2 text-sm">
            Cancel downloads past
            <input type="number" min={0} step={1} value={gb} onChange={(e) => setGb(e.target.value)} className={`${input} w-28`} aria-label="GB" />
            GB
            <select value={period} onChange={(e) => setPeriod(e.target.value as DownloadPeriod)} className={input} aria-label="Period">
              {DOWNLOAD_PERIODS.map((p) => (
                <option key={p} value={p}>
                  {DOWNLOAD_PERIOD_LABELS[p]}
                </option>
              ))}
            </select>
            (0 is off)
          </label>
          <p className="text-xs text-ink-faint">
            Counts everything someone has downloaded in that time, including downloads they’ve since deleted. Only downloads still on their way are cancelled. Finished
            ones stay on their device. Checked every minute.
          </p>
          <label className="block text-sm">
            <span className="text-ink-muted">Reason kept in Silo’s history</span>
            <input value={downloadMessage} onChange={(e) => setDownloadMessage(e.target.value)} maxLength={500} className={`${input} mt-1 w-full`} />
          </label>
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Accounts left out</legend>
          {exempt.length > 0 && (
            <ul className="flex flex-wrap gap-2">
              {exempt.map((id) => (
                <li key={id} className="flex items-center gap-1 rounded-full border border-line px-2.5 py-0.5 text-sm">
                  {names.get(id) ?? `Account ${id}`}
                  <button type="button" onClick={() => setExempt(exempt.filter((x) => x !== id))} className="text-ink-faint hover:text-ink" aria-label={`Remove ${names.get(id) ?? id}`}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex gap-2">
            <select value={adding} onChange={(e) => setAdding(e.target.value)} className={`${input} min-w-0 flex-1`} aria-label="Account to leave out">
              <option value="">Choose an account…</option>
              {view.users
                .filter((u) => !exempt.includes(u.id))
                .map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
            </select>
            <button
              type="button"
              className={secondary}
              disabled={!adding}
              onClick={() => {
                setExempt([...exempt, adding]);
                setAdding('');
              }}
            >
              Add
            </button>
          </div>
        </fieldset>

        <button type="submit" className={primary} disabled={busy}>
          Save limits
        </button>
      </form>

      <div className="mt-6 border-t border-line pt-4">
        <h3 className="text-sm font-medium">Control key</h3>
        <p className="mt-1 text-xs text-ink-faint">
          A Silo API key from an admin account that may manage playback sessions and downloads. Almanac checks it before saving and only ever sends it to your Silo.{' '}
          {view.keySet ? 'A key is saved; paste a new one to replace it.' : 'No key yet, so Almanac can only watch.'}
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <input
            type="password"
            autoComplete="off"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="sa_…"
            className={`${input} min-w-0 flex-1`}
            aria-label="Control key"
          />
          <button type="button" className={primary} disabled={busy || !key.trim()} onClick={() => void saveKey()}>
            Save key
          </button>
          {view.keySet && (
            <>
              <button type="button" className={secondary} disabled={busy} onClick={() => void test()}>
                Test
              </button>
              <button type="button" className={secondary} disabled={busy} onClick={() => void save({ key: null, watchOnly: true }, 'Key removed. Almanac is back to watching only.')}>
                Remove
              </button>
            </>
          )}
        </div>
      </div>

      {message && <p className={`mt-3 text-sm ${message.ok ? 'text-ink-muted' : 'text-red-200'}`}>{message.text}</p>}
      {view.updatedBy && (
        <p className="mt-2 text-xs text-ink-faint">
          Last changed by {view.updatedBy} {view.updatedAt ? formatWhen(view.updatedAt) : ''}
        </p>
      )}

      <div className="mt-6 border-t border-line pt-4">
        <h3 className="text-sm font-medium">Recent actions</h3>
        {view.actions.length === 0 ? (
          <p className="mt-1 text-sm text-ink-faint">Nothing yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-line text-sm">
            {view.actions.map((a) => (
              <li key={a.id} className="py-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <a href={`/users/${encodeURIComponent(a.userId)}`} className="font-medium hover:underline">
                    {a.username ?? `Account ${a.userId}`}
                  </a>
                  <span className="text-xs text-ink-faint">{formatWhen(a.at)}</span>
                </div>
                <p className="text-ink-muted">
                  {a.watchOnly && <span className="mr-1 rounded bg-line px-1.5 py-0.5 text-xs text-ink">Watch only</span>}
                  {a.detail}
                </p>
                {a.error && <p className="text-xs text-red-200">Didn’t work: {a.error}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
