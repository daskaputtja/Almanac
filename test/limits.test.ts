import { describe, expect, it } from 'vitest';
import type { ActivitySnapshot } from '../shared/activity.js';
import { openDatabase } from '../server/db/database.js';
import { LimitsError, LimitsService, type SiloControl } from '../server/limits/limits.js';
import type { SiloDownload } from '../server/silo/types.js';

const SILO = 'https://silo.example.com';
const KEY = 'sa_control_key_for_tests_0123456789';
const GB = 1_000_000_000;
const T0 = Date.parse('2026-12-19T20:00:00Z');
const min = (n: number) => n * 60_000;

function setup(opts: { checkFails?: string; actFails?: boolean } = {}) {
  const db = openDatabase(':memory:');
  const calls: string[] = [];
  const told: string[] = [];
  let pending: SiloDownload[] = [];
  const control: SiloControl = {
    async terminateSession(id, reason) {
      if (opts.actFails) throw new Error('Silo is down');
      calls.push(`terminate ${id}: ${reason}`);
    },
    async revokeDownloads(ids, reason) {
      if (opts.actFails) throw new Error('Silo is down');
      calls.push(`revoke ${ids.join(',')}: ${reason}`);
    },
    async listInProgressDownloads() {
      return pending;
    },
    async check() {
      if (opts.checkFails) throw new LimitsError(opts.checkFails);
    },
  };
  const service = new LimitsService(db, { siloUrl: SILO, control: () => control, tellStaff: (a) => told.push(a.detail), log: () => {} });
  return { db, service, calls, told, setPending: (d: SiloDownload[]) => (pending = d) };
}

function stream(id: string, user: string, startedAt: number, device = 'tv-1', title = 'Episode'): ActivitySnapshot['streams'][number] {
  return {
    id,
    user: { id: user, name: `user${user}` },
    media: { title, seriesTitle: 'A Show' },
    progress: { startedAt: new Date(startedAt).toISOString() },
    client: { name: 'Living room TV', deviceId: device },
  } as unknown as ActivitySnapshot['streams'][number];
}

function snapshot(streams: ActivitySnapshot['streams']): ActivitySnapshot {
  return { streams, summary: {} as ActivitySnapshot['summary'], fetchedAt: new Date().toISOString(), error: null };
}

describe('limit settings', () => {
  it('starts off and in watch-only mode', () => {
    const { service } = setup();
    const v = service.view();
    expect(v.settings.watchOnly).toBe(true);
    expect(v.settings.streamMaxMinutes).toBe(0);
    expect(v.settings.downloadLimitGb).toBe(0);
    expect(v.keySet).toBe(false);
  });

  it('won’t leave watch-only mode without a control key', async () => {
    const { service } = setup();
    await expect(service.update({ streamMaxMinutes: 240, watchOnly: false }, 'sam')).rejects.toThrow(/control key/);
    await service.update({ key: KEY }, 'sam');
    const v = await service.update({ streamMaxMinutes: 240, watchOnly: false }, 'sam');
    expect(v.settings.watchOnly).toBe(false);
    expect(v.keySet).toBe(true);
    expect(JSON.stringify(v)).not.toContain(KEY);
  });

  it('only keeps a key Silo accepts for ending streams and cancelling downloads', async () => {
    const { service } = setup({ checkFails: 'Silo accepted the key but won’t let it end streams.' });
    await expect(service.update({ key: KEY }, 'sam')).rejects.toThrow(/end streams/);
    expect(service.view().keySet).toBe(false);
  });

  it('never uses a key saved for a different Silo address', async () => {
    const a = setup();
    await a.service.update({ key: KEY }, 'sam');
    const moved = new LimitsService(a.db, { siloUrl: 'https://other.example.com', control: () => ({}) as SiloControl, log: () => {} });
    expect(moved.view().keySet).toBe(false);
  });

  it('checks the numbers', async () => {
    const { service } = setup();
    await expect(service.update({ streamMaxMinutes: 5 }, 'sam')).rejects.toThrow(/at least 10 minutes/);
    await expect(service.update({ downloadLimitGb: -1 }, 'sam')).rejects.toThrow(/GB/);
    await expect(service.update({ downloadPeriod: 'fortnight' }, 'sam')).rejects.toThrow(/period/);
    await expect(service.update({ exemptUserIds: ['1; DROP'] }, 'sam')).rejects.toThrow(/accounts/);
    const v = await service.update({ downloadLimitGb: 165, downloadPeriod: 'week', exemptUserIds: ['3', '3'] }, 'sam');
    expect(v.settings).toMatchObject({ downloadLimitGb: 165, downloadPeriod: 'week', exemptUserIds: ['3'] });
  });
});

describe('stream limit', () => {
  it('ends a stream once someone has watched past the limit, once', async () => {
    const { service, calls, told } = setup();
    await service.update({ key: KEY, streamMaxMinutes: 120, watchOnly: false, streamMessage: 'Take a break.' }, 'sam');
    expect(await service.onSnapshot(snapshot([stream('s1', '7', T0)]), T0 + min(119))).toBe(0);
    expect(await service.onSnapshot(snapshot([stream('s1', '7', T0)]), T0 + min(121))).toBe(1);
    expect(await service.onSnapshot(snapshot([stream('s1', '7', T0)]), T0 + min(122))).toBe(0);
    expect(calls).toEqual(['terminate s1: Take a break.']);
    expect(told[0]).toMatch(/after 2 h 1 min of watching on Living room TV \(limit 2 h\)/);
  });

  it('counts autoplaying episodes as one stretch, but not a real break', async () => {
    const { service, calls } = setup();
    await service.update({ key: KEY, streamMaxMinutes: 90, watchOnly: false }, 'sam');
    // Episode 1 for 50 minutes, a 2-minute gap, then episode 2.
    await service.onSnapshot(snapshot([stream('e1', '7', T0)]), T0 + min(50));
    await service.onSnapshot(snapshot([]), T0 + min(51));
    await service.onSnapshot(snapshot([stream('e2', '7', T0 + min(52))]), T0 + min(52));
    expect(await service.onSnapshot(snapshot([stream('e2', '7', T0 + min(52))]), T0 + min(91))).toBe(1);
    expect(calls).toEqual([expect.stringMatching(/^terminate e2:/)]);

    // A 20-minute break starts a new stretch.
    const fresh = setup();
    await fresh.service.update({ key: KEY, streamMaxMinutes: 90, watchOnly: false }, 'sam');
    await fresh.service.onSnapshot(snapshot([stream('e1', '7', T0)]), T0 + min(50));
    await fresh.service.onSnapshot(snapshot([]), T0 + min(70));
    await fresh.service.onSnapshot(snapshot([stream('e2', '7', T0 + min(72))]), T0 + min(72));
    expect(await fresh.service.onSnapshot(snapshot([stream('e2', '7', T0 + min(72))]), T0 + min(140))).toBe(0);
  });

  it('keeps separate devices separate and skips exempt accounts', async () => {
    const { service, calls } = setup();
    await service.update({ key: KEY, streamMaxMinutes: 60, watchOnly: false, exemptUserIds: ['8'] }, 'sam');
    await service.onSnapshot(snapshot([stream('a', '7', T0, 'tv'), stream('b', '7', T0 + min(30), 'phone'), stream('c', '8', T0)]), T0 + min(61));
    expect(calls).toEqual([expect.stringMatching(/^terminate a:/)]);
  });

  it('only records what it would do in watch-only mode', async () => {
    const { service, calls } = setup();
    await service.update({ streamMaxMinutes: 60 }, 'sam');
    expect(await service.onSnapshot(snapshot([stream('a', '7', T0)]), T0 + min(61))).toBe(1);
    expect(calls).toEqual([]);
    expect(service.view().actions).toMatchObject([{ kind: 'stream', userId: '7', watchOnly: true, error: null }]);
  });

  it('records a failure and tries again later', async () => {
    const { service, calls } = setup({ actFails: true });
    await service.update({ key: KEY, streamMaxMinutes: 60, watchOnly: false }, 'sam').catch(() => {});
    // The key check passed; acting fails.
    expect(await service.onSnapshot(snapshot([stream('a', '7', T0)]), T0 + min(61))).toBe(0);
    expect(service.view().actions[0]!.error).toBe('Silo is down');
    expect(calls).toEqual([]);
  });
});

describe('download limit', () => {
  const dl = (id: string, user: string, gb: number | null, createdAt: number, status = 'preparing'): SiloDownload => ({
    id,
    user_id: user,
    username: `user${user}`,
    title: `Movie ${id}`,
    status,
    file_size: gb === null ? undefined : gb * GB,
    created_at: new Date(createdAt).toISOString(),
  });
  const finished = (db: ReturnType<typeof setup>['db'], id: string, user: string, gb: number, createdAt: number, status = 'completed') =>
    db
      .prepare('INSERT INTO downloads (id, user_id, status, file_size, created_at, present, synced_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
      .run(id, user, status, gb * GB, new Date(createdAt).toISOString(), new Date(createdAt).toISOString());

  it('cancels the downloads that take someone past the limit, keeping what they finished', async () => {
    const { db, service, calls, setPending } = setup();
    await service.update({ key: KEY, downloadLimitGb: 165, downloadPeriod: 'month', watchOnly: false, downloadMessage: 'Over 165 GB' }, 'sam');
    finished(db, 'old', '7', 150, T0 - 86_400_000 * 3);
    finished(db, 'gone', '7', 500, T0 - 86_400_000 * 40); // outside the 30 days
    finished(db, 'cancelled', '7', 100, T0 - 86_400_000, 'revoked'); // doesn't count
    setPending([dl('a', '7', 10, T0 - min(30)), dl('b', '7', 10, T0 - min(20)), dl('c', '7', 2, T0 - min(10)), dl('x', '9', 300, T0 - min(5))]);
    expect(await service.checkDownloads(T0)).toBe(3);
    // 150 + 10 = 160 fits; b would make 170, so b goes and so does everything after it. User 9's 300 GB is over on its own.
    expect(calls).toEqual(['revoke b: Over 165 GB', 'revoke c: Over 165 GB', 'revoke x: Over 165 GB']);
  });

  it('applies the limit per account', async () => {
    const { service, calls, setPending } = setup();
    await service.update({ key: KEY, downloadLimitGb: 165, watchOnly: false }, 'sam');
    setPending([dl('x', '9', 300, T0 - min(5)), dl('y', '10', 100, T0 - min(5))]);
    await service.checkDownloads(T0);
    expect(calls).toEqual([expect.stringMatching(/^revoke x:/)]);
  });

  it('waits for a size, unless they are already over', async () => {
    const { db, service, calls, setPending } = setup();
    await service.update({ key: KEY, downloadLimitGb: 50, watchOnly: false }, 'sam');
    setPending([dl('unsized', '7', null, T0 - min(5))]);
    expect(await service.checkDownloads(T0)).toBe(0);
    finished(db, 'big', '7', 60, T0 - 86_400_000);
    expect(await service.checkDownloads(T0)).toBe(1);
    expect(calls).toEqual([expect.stringMatching(/^revoke unsized:/)]);
  });

  it('doesn’t count a cancelled download again before the next sync', async () => {
    const { db, service, calls, setPending } = setup();
    await service.update({ key: KEY, downloadLimitGb: 20, watchOnly: false }, 'sam');
    setPending([dl('a', '7', 15, T0 - min(10)), dl('b', '7', 10, T0 - min(5))]);
    await service.checkDownloads(T0);
    expect(calls).toEqual([expect.stringMatching(/^revoke b:/)]);
    // Almanac's copy still says b is preparing until the next sync; a new 4 GB one still fits.
    finished(db, 'b', '7', 10, T0 - min(5), 'preparing');
    setPending([dl('a', '7', 15, T0 - min(10)), dl('c', '7', 4, T0 - min(1))]);
    await service.checkDownloads(T0 + min(1));
    expect(calls).toHaveLength(1);
  });

  it('does nothing when the limit is off', async () => {
    const { service, calls, setPending } = setup();
    await service.update({ key: KEY }, 'sam');
    setPending([dl('x', '9', 3000, T0 - min(5))]);
    expect(await service.checkDownloads(T0)).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe('the control key talking to Silo', () => {
  it('ends sessions and cancels downloads at Silo’s addresses, and spots a key without permission', async () => {
    const { createServer } = await import('node:http');
    const seen: { method: string; url: string; auth: string; body: string }[] = [];
    let allow = true;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, auth: req.headers.authorization ?? '', body });
        res.setHeader('content-type', 'application/json');
        if (!allow) return res.writeHead(403).end(JSON.stringify({ title: 'Forbidden', detail: 'missing scope' }));
        if (req.url!.includes('00000000-0000-0000-0000-000000000000/terminate')) return res.writeHead(404).end(JSON.stringify({ title: 'Not found' }));
        if (req.url!.startsWith('/api/v2/admin/downloads/entries')) return res.writeHead(200).end(JSON.stringify({ items: [], page: { has_more: false } }));
        res.writeHead(200).end(JSON.stringify({ revoked: 1, download_ids: [], bytes: 0, paused_monitors: 0, authority_revoked: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as { port: number };
    const { siloControl } = await import('../server/limits/limits.js');
    const control = siloControl(`http://127.0.0.1:${port}`, KEY);
    try {
      await control.check();
      await control.terminateSession('abc', 'Take a break.');
      await control.revokeDownloads(['d1'], 'Over 165 GB');
      expect(seen.map((s) => `${s.method} ${s.url.split('?')[0]}`)).toEqual([
        'POST /api/v2/admin/sessions/00000000-0000-0000-0000-000000000000/terminate',
        'GET /api/v2/admin/downloads/entries',
        'POST /api/v2/admin/downloads/revoke',
        'POST /api/v2/admin/sessions/abc/terminate',
        'POST /api/v2/admin/downloads/revoke',
      ]);
      expect(seen.every((s) => s.auth === `Bearer ${KEY}`)).toBe(true);
      expect(JSON.parse(seen[3]!.body)).toEqual({ reason: 'Take a break.' });
      expect(JSON.parse(seen[4]!.body)).toEqual({ ids: ['d1'], reason: 'Over 165 GB' });
      allow = false;
      await expect(control.check()).rejects.toThrow(/won’t let it end streams/);
    } finally {
      server.close();
    }
  });
});
