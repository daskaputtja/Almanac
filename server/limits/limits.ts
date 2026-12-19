import {
  DEFAULT_LIMITS,
  DOWNLOAD_PERIOD_DAYS,
  DOWNLOAD_PERIODS,
  STREAM_BREAK_MINUTES,
  type DownloadPeriod,
  type LimitAction,
  type LimitActionKind,
  type LimitSettings,
  type LimitsView,
} from '../../shared/limits.js';
import type { ActivitySnapshot } from '../../shared/activity.js';
import type { Database } from '../db/database.js';
import { SettingsStore } from '../db/settings.js';
import { SiloClient, SiloError } from '../silo/client.js';
import type { SiloDownload } from '../silo/types.js';

const SETTINGS_KEY = 'limits';
const KEY_KEY = 'limits.controlKey';
/** How often in-progress downloads are checked. */
const DOWNLOAD_CHECK_MS = 60_000;
/** A failed attempt is tried again after this long. */
const RETRY_MS = 5 * 60_000;
/** Downloads that are still on their way: the ones a cancel can stop. */
const IN_PROGRESS = ['preparing', 'ready', 'downloading'];
const GB = 1_000_000_000;
const KEEP_ACTIONS_DAYS = 180;

export class LimitsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 = 400,
  ) {
    super(message);
  }
}

/** The writes the limits make in Silo, through the control key. */
export interface SiloControl {
  terminateSession(sessionId: string, reason: string): Promise<void>;
  revokeDownloads(ids: string[], reason: string): Promise<void>;
  listInProgressDownloads(): Promise<SiloDownload[]>;
  /** Throws if the key can't end sessions or cancel downloads. */
  check(): Promise<void>;
}

/** The control key, talking to the real Silo. */
export function siloControl(siloUrl: string, key: string): SiloControl {
  const client = new SiloClient(siloUrl, key);
  // An id no session or download has: Silo answers 404 to a key that may act, 403 to one that may not.
  const NOBODY = '00000000-0000-0000-0000-000000000000';
  return {
    async terminateSession(sessionId, reason) {
      try {
        await client.post(`/api/v2/admin/sessions/${encodeURIComponent(sessionId)}/terminate`, { reason });
      } catch (err) {
        // Already over: nothing left to end.
        if (err instanceof SiloError && err.status === 404) return;
        throw err;
      }
    },
    async revokeDownloads(ids, reason) {
      for (let i = 0; i < ids.length; i += 500) await client.post('/api/v2/admin/downloads/revoke', { ids: ids.slice(i, i + 500), reason: reason.slice(0, 500) });
    },
    async listInProgressDownloads() {
      const lists = await Promise.all(IN_PROGRESS.map((status) => client.listDownloadsWithStatus(status)));
      return lists.flat();
    },
    async check() {
      const allowed = async (attempt: () => Promise<unknown>, what: string) => {
        try {
          await attempt();
        } catch (err) {
          if (err instanceof SiloError && (err.status === 404 || err.status === 409 || err.status === 422)) return;
          if (err instanceof SiloError && err.status === 403) throw new LimitsError(`Silo accepted the key but won’t let it ${what}. Give the key permission to manage playback sessions and downloads, or use a key from an admin account.`);
          throw err;
        }
      };
      await allowed(() => client.post(`/api/v2/admin/sessions/${NOBODY}/terminate`, { reason: 'Almanac checking its key' }), 'end streams');
      await allowed(() => client.listDownloadsWithStatus('preparing'), 'see downloads');
      await allowed(() => client.post('/api/v2/admin/downloads/revoke', { ids: [NOBODY], reason: 'Almanac checking its key' }), 'cancel downloads');
    },
  };
}

interface StoredKey {
  key: string;
  /** The Silo the key was entered for. It is never sent anywhere else. */
  siloUrl: string;
}

interface Chain {
  /** When this stretch of watching started. */
  since: number;
  lastSeen: number;
}

interface Options {
  /** SILO_URL, or null with mock data (nothing to act on). */
  siloUrl: string | null;
  control?: (siloUrl: string, key: string) => SiloControl;
  /** Tell staff (Discord, the phone app) what was done. */
  tellStaff?: (action: LimitAction) => void;
  log?: (message: string) => void;
}

/**
 * Ends streams that run too long and cancels downloads that take someone
 * past their limit. Uses its own Silo key, separate from the read-only one
 * the rest of Almanac uses, and does nothing until an admin sets a limit.
 * Starts in watch-only mode, which records what it would have done.
 */
export class LimitsService {
  private readonly settings: SettingsStore;
  private readonly chains = new Map<string, Chain>();
  private timer: NodeJS.Timeout | null = null;
  private problem: string | null = null;
  private checking = false;
  private readonly log: (message: string) => void;

  constructor(
    private readonly db: Database,
    private readonly options: Options,
  ) {
    this.settings = new SettingsStore(db);
    this.log = options.log ?? console.log;
  }

  // --- Settings -----------------------------------------------------------------

  current(): LimitSettings {
    return { ...DEFAULT_LIMITS, ...(this.settings.get<Partial<LimitSettings>>(SETTINGS_KEY)?.value ?? {}) };
  }

  view(): LimitsView {
    const stored = this.settings.get<Partial<LimitSettings>>(SETTINGS_KEY);
    const actions = this.db
      .prepare('SELECT id, at, kind, user_id, username, detail, watch_only, error FROM limit_actions ORDER BY at DESC, id DESC LIMIT 100')
      .all() as { id: number; at: string; kind: LimitActionKind; user_id: string; username: string | null; detail: string; watch_only: number; error: string | null }[];
    const users = this.db.prepare("SELECT id, username FROM silo_users ORDER BY username COLLATE NOCASE").all() as { id: string; username: string }[];
    return {
      settings: this.current(),
      keySet: Boolean(this.key()),
      problem: this.options.siloUrl ? this.problem : 'Limits need a real Silo server; they’re off with mock data.',
      updatedBy: stored?.updatedBy ?? null,
      updatedAt: stored?.updatedAt ?? null,
      actions: actions.map((a) => ({ id: a.id, at: a.at, kind: a.kind, userId: a.user_id, username: a.username, detail: a.detail, watchOnly: a.watch_only === 1, error: a.error })),
      users: users.map((u) => ({ id: String(u.id), name: u.username })),
    };
  }

  /** Save settings, and the control key when a new one is given (null removes it). */
  async update(input: Record<string, unknown>, by: string): Promise<LimitsView> {
    const next = { ...this.current() };
    if (input.watchOnly !== undefined) next.watchOnly = input.watchOnly !== false;
    if (input.streamMaxMinutes !== undefined) next.streamMaxMinutes = whole(input.streamMaxMinutes, 'The stream limit', 0, 7 * 24 * 60);
    if (input.streamMaxMinutes !== undefined && next.streamMaxMinutes > 0 && next.streamMaxMinutes < 10) throw new LimitsError('Set the stream limit to at least 10 minutes, or 0 to turn it off.');
    if (input.streamMessage !== undefined) next.streamMessage = message(input.streamMessage, DEFAULT_LIMITS.streamMessage, 1024);
    if (input.downloadLimitGb !== undefined) {
      const gb = Number(input.downloadLimitGb);
      if (!Number.isFinite(gb) || gb < 0 || gb > 1_000_000) throw new LimitsError('The download limit must be a number of GB, or 0 to turn it off.');
      next.downloadLimitGb = Math.round(gb * 10) / 10;
    }
    if (input.downloadPeriod !== undefined) {
      if (!DOWNLOAD_PERIODS.includes(input.downloadPeriod as DownloadPeriod)) throw new LimitsError('Choose a period for the download limit.');
      next.downloadPeriod = input.downloadPeriod as DownloadPeriod;
    }
    if (input.downloadMessage !== undefined) next.downloadMessage = message(input.downloadMessage, DEFAULT_LIMITS.downloadMessage, 500);
    if (input.exemptUserIds !== undefined) {
      if (!Array.isArray(input.exemptUserIds) || input.exemptUserIds.some((id) => typeof id !== 'string' || !/^[1-9][0-9]{0,9}$/.test(id))) throw new LimitsError('Choose the accounts to leave out from the list.');
      next.exemptUserIds = [...new Set(input.exemptUserIds as string[])].slice(0, 1000);
    }

    if (input.key !== undefined) {
      if (input.key === null || input.key === '') this.settings.delete(KEY_KEY);
      else {
        if (!this.options.siloUrl) throw new LimitsError('Limits need a real Silo server; they’re off with mock data.');
        const key = String(input.key).trim();
        if (!/^\S{16,512}$/.test(key)) throw new LimitsError('That doesn’t look like a Silo API key. Paste the whole key, starting sa_.');
        // Only keep a key that works, so a typo doesn't sit there silently doing nothing.
        await this.control(this.options.siloUrl, key).check().catch((err: unknown) => {
          throw err instanceof LimitsError ? err : new LimitsError(`Silo didn’t accept that key: ${err instanceof Error ? err.message : String(err)}`);
        });
        this.settings.set(KEY_KEY, { key, siloUrl: this.options.siloUrl } satisfies StoredKey, by);
        this.problem = null;
      }
    }

    const acting = !next.watchOnly && (next.streamMaxMinutes > 0 || next.downloadLimitGb > 0);
    if (acting && !this.key()) throw new LimitsError('Add a control key before turning watch-only off. Without one, Almanac can only watch.', 409);
    this.settings.set(SETTINGS_KEY, next, by);
    return this.view();
  }

  /** Check the saved key still works. */
  async test(): Promise<string> {
    const key = this.key();
    if (!key || !this.options.siloUrl) throw new LimitsError('Add a control key first.');
    await this.control(this.options.siloUrl, key).check();
    this.problem = null;
    return 'Silo accepted the key, and it can end streams and cancel downloads.';
  }

  // --- Running ------------------------------------------------------------------

  start(): void {
    if (this.timer) return;
    const tick = async () => {
      await this.checkDownloads();
      this.timer = setTimeout(() => void tick(), DOWNLOAD_CHECK_MS);
    };
    this.timer = setTimeout(() => void tick(), 15_000);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Called with every activity snapshot: ends streams past the limit. */
  async onSnapshot(snapshot: ActivitySnapshot, now = Date.now()): Promise<number> {
    if (snapshot.error || !snapshot.fetchedAt) return 0;
    const s = this.current();
    const breakMs = STREAM_BREAK_MINUTES * 60_000;
    // Watching stretches, per person and device: a short break between episodes doesn't end one.
    const seen = new Set<string>();
    for (const stream of snapshot.streams) {
      const key = `${stream.user.id}|${stream.client.deviceId ?? stream.client.name ?? stream.id}`;
      seen.add(key);
      const started = Date.parse(stream.progress.startedAt);
      const chain = this.chains.get(key);
      // Part of the same stretch if it started within a short break of when they were last seen watching
      // (judged by its start, so a missed poll or two doesn't reset anything).
      const since = chain && (Number.isNaN(started) || started - chain.lastSeen <= breakMs) ? Math.min(chain.since, Number.isNaN(started) ? now : started) : started;
      this.chains.set(key, { since: Number.isNaN(since) ? now : since, lastSeen: now });
    }
    for (const [key, chain] of this.chains) if (!seen.has(key) && now - chain.lastSeen > breakMs) this.chains.delete(key);

    if (s.streamMaxMinutes <= 0) return 0;
    const exempt = new Set(s.exemptUserIds);
    const limitMs = s.streamMaxMinutes * 60_000;
    let acted = 0;
    for (const stream of snapshot.streams) {
      if (exempt.has(stream.user.id)) continue;
      const chain = this.chains.get(`${stream.user.id}|${stream.client.deviceId ?? stream.client.name ?? stream.id}`);
      if (!chain || now - chain.since < limitMs) continue;
      const what = stream.media.seriesTitle ? `${stream.media.seriesTitle}: ${stream.media.title}` : stream.media.title;
      const detail = `Ended “${what}” after ${duration(now - chain.since)} of watching${stream.client.name ? ` on ${stream.client.name}` : ''} (limit ${duration(limitMs)}).`;
      const done = await this.act('stream', stream.id, stream.user.id, stream.user.name, detail, s.watchOnly, (control) => control.terminateSession(stream.id, s.streamMessage), now);
      if (done) acted++;
    }
    return acted;
  }

  /** Cancel in-progress downloads that take someone past the download limit. */
  async checkDownloads(now = Date.now()): Promise<number> {
    const s = this.current();
    const key = this.key();
    if (s.downloadLimitGb <= 0 || !key || !this.options.siloUrl || this.checking) return 0;
    this.checking = true;
    try {
      const control = this.control(this.options.siloUrl, key);
      let inProgress: SiloDownload[];
      try {
        inProgress = await control.listInProgressDownloads();
        this.problem = null;
      } catch (err) {
        this.noteProblem(err);
        return 0;
      }
      return await this.enforceDownloads(inProgress, s, now);
    } finally {
      this.checking = false;
    }
  }

  /** Separate from the Silo call so tests can hand it downloads directly. */
  async enforceDownloads(inProgress: SiloDownload[], s: LimitSettings, now = Date.now()): Promise<number> {
    const limit = s.downloadLimitGb * GB;
    const days = DOWNLOAD_PERIOD_DAYS[s.downloadPeriod];
    const from = days === null ? '' : new Date(now - days * 86_400_000).toISOString();
    const exempt = new Set(s.exemptUserIds);
    const byUser = new Map<string, SiloDownload[]>();
    for (const d of inProgress) {
      const user = String(d.user_id);
      if (exempt.has(user) || d.created_at < from) continue;
      let list = byUser.get(user);
      if (!list) byUser.set(user, (list = []));
      list.push(d);
    }

    let acted = 0;
    for (const [user, pending] of byUser) {
      const pendingIds = new Set(pending.map((d) => d.id));
      // Everything else they've downloaded in the period: finished, or deleted since. Cancelled ones don't count.
      const earlier = this.db
        .prepare(
          `SELECT id, file_size FROM downloads WHERE user_id = ? AND created_at >= ? AND COALESCE(status, '') NOT IN ('revoked', 'failed')
             AND id NOT IN (SELECT target FROM limit_actions WHERE kind = 'download' AND watch_only = 0 AND error IS NULL)`,
        )
        .all(user, from) as { id: string; file_size: number | null }[];
      let used = earlier.filter((d) => !pendingIds.has(d.id)).reduce((sum, d) => sum + (d.file_size ?? 0), 0);
      // Oldest first: the downloads that take them over are the ones cancelled.
      pending.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      const cancel: SiloDownload[] = [];
      for (const d of pending) {
        if (cancel.length || used >= limit) {
          cancel.push(d);
          continue;
        }
        // Not sized yet: it can't be judged until Silo knows how big it is.
        if (d.file_size == null) continue;
        if (used + d.file_size > limit) cancel.push(d);
        else used += d.file_size;
      }
      for (const d of cancel) {
        const what = d.episode?.season_number != null ? `${d.title ?? 'An episode'} S${d.episode.season_number}E${d.episode.episode_number ?? '?'}` : (d.title ?? 'A download');
        const size = d.file_size != null ? ` (${gb(d.file_size)})` : '';
        const detail = `Cancelled “${what}”${size}: it takes them past ${gb(limit)} ${periodText(s.downloadPeriod)} (${gb(used)} already).`;
        const done = await this.act('download', d.id, user, d.username ?? null, detail, s.watchOnly, (control) => control.revokeDownloads([d.id], s.downloadMessage), now);
        if (done) acted++;
      }
    }
    return acted;
  }

  // --- Helpers ------------------------------------------------------------------

  private key(): string | null {
    const stored = this.settings.get<StoredKey>(KEY_KEY)?.value;
    // A key only ever goes to the Silo it was entered for.
    if (!stored || !this.options.siloUrl || stored.siloUrl !== this.options.siloUrl) return null;
    return stored.key;
  }

  private control(siloUrl: string, key: string): SiloControl {
    return (this.options.control ?? siloControl)(siloUrl, key);
  }

  /** Do (or in watch-only mode, record) one action, once per stream or download. */
  private async act(
    kind: LimitActionKind,
    target: string,
    userId: string,
    username: string | null,
    detail: string,
    watchOnly: boolean,
    run: (control: SiloControl) => Promise<void>,
    now: number,
  ): Promise<boolean> {
    const previous = this.db.prepare('SELECT id, at, error FROM limit_actions WHERE kind = ? AND target = ? AND watch_only = ?').get(kind, target, watchOnly ? 1 : 0) as
      | { id: number; at: string; error: string | null }
      | undefined;
    if (previous && (!previous.error || now - Date.parse(previous.at) < RETRY_MS)) return false;

    let error: string | null = null;
    if (!watchOnly) {
      const key = this.key();
      if (!key || !this.options.siloUrl) error = 'No control key.';
      else {
        try {
          await run(this.control(this.options.siloUrl, key));
        } catch (err) {
          error = err instanceof Error ? err.message : String(err);
          this.noteProblem(err);
        }
      }
    }
    const at = new Date(now).toISOString();
    this.db
      .prepare(
        `INSERT INTO limit_actions (at, kind, target, user_id, username, detail, watch_only, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (kind, target, watch_only) DO UPDATE SET at = excluded.at, detail = excluded.detail, error = excluded.error`,
      )
      .run(at, kind, target, userId, username, detail, watchOnly ? 1 : 0, error);
    this.db.prepare('DELETE FROM limit_actions WHERE at < ?').run(new Date(now - KEEP_ACTIONS_DAYS * 86_400_000).toISOString());
    const row = this.db.prepare('SELECT id FROM limit_actions WHERE kind = ? AND target = ? AND watch_only = ?').get(kind, target, watchOnly ? 1 : 0) as { id: number };
    const action: LimitAction = { id: row.id, at, kind, userId, username, detail, watchOnly, error };
    if (error) this.log(`Limit not applied to ${username ?? userId}: ${error}`);
    else this.log(`${watchOnly ? 'Would have: ' : ''}${detail} (${username ?? userId})`);
    if (!error) {
      try {
        this.options.tellStaff?.(action);
      } catch {
        // Telling staff is a courtesy; the action stands.
      }
    }
    return !error;
  }

  private noteProblem(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    if (message !== this.problem) this.log(`Limits: ${message}`);
    this.problem = message;
  }
}

function whole(value: unknown, label: string, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new LimitsError(`${label} must be a whole number of minutes between ${min} and ${max}.`);
  return n;
}

function message(value: unknown, fallback: string, max: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return (text || fallback).slice(0, max);
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h ? (m ? `${h} h ${m} min` : `${h} h`) : `${m} min`;
}

function gb(bytes: number): string {
  const n = bytes / GB;
  return `${n >= 100 ? Math.round(n) : n.toFixed(1)} GB`;
}

function periodText(period: DownloadPeriod): string {
  return period === 'all' ? 'in total' : period === 'day' ? 'in 24 hours' : period === 'week' ? 'in 7 days' : 'in 30 days';
}
