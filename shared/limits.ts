/**
 * Limits Almanac enforces itself, through a second Silo key that may end
 * streams and cancel downloads. Off until an admin turns them on.
 */

export type DownloadPeriod = 'day' | 'week' | 'month' | 'all';

export const DOWNLOAD_PERIODS: DownloadPeriod[] = ['day', 'week', 'month', 'all'];

export const DOWNLOAD_PERIOD_LABELS: Record<DownloadPeriod, string> = {
  day: 'in 24 hours',
  week: 'in 7 days',
  month: 'in 30 days',
  all: 'ever',
};

export const DOWNLOAD_PERIOD_DAYS: Record<DownloadPeriod, number | null> = { day: 1, week: 7, month: 30, all: null };

/** Breaks shorter than this don't end a stretch of streaming, so autoplaying episodes add up. */
export const STREAM_BREAK_MINUTES = 5;

export interface LimitSettings {
  /** Only record what Almanac would have done. On until an admin turns it off. */
  watchOnly: boolean;
  /** End a stream once someone has watched this long without a break. 0 is off. */
  streamMaxMinutes: number;
  /** Shown on the player when a stream is ended. */
  streamMessage: string;
  /** Cancel downloads that take someone past this many GB. 0 is off. */
  downloadLimitGb: number;
  downloadPeriod: DownloadPeriod;
  /** Kept with each cancelled download in Silo's history. */
  downloadMessage: string;
  /** Silo user ids the limits never apply to. */
  exemptUserIds: string[];
}

export const DEFAULT_LIMITS: LimitSettings = {
  watchOnly: true,
  streamMaxMinutes: 0,
  streamMessage: 'You’ve been streaming for a long time without a break, so this stream was ended. Take a few minutes before starting again.',
  downloadLimitGb: 0,
  downloadPeriod: 'month',
  downloadMessage: 'Over the download limit',
  exemptUserIds: [],
};

export type LimitActionKind = 'stream' | 'download';

export interface LimitAction {
  id: number;
  at: string;
  kind: LimitActionKind;
  userId: string;
  username: string | null;
  /** What was ended or cancelled, and why. */
  detail: string;
  /** Only recorded, because watch-only mode was on. */
  watchOnly: boolean;
  /** Silo refused or couldn't be reached. */
  error: string | null;
}

export interface LimitsView {
  settings: LimitSettings;
  /** A control key has been saved (it is never sent back). */
  keySet: boolean;
  /** The last problem talking to Silo with the control key, if any. */
  problem: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
  actions: LimitAction[];
  /** People the limits can be set to skip. */
  users: { id: string; name: string }[];
}
