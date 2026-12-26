import assert from 'node:assert/strict';
import test from 'node:test';
import { Miniflare } from 'miniflare';
import { advanceTraffic } from '../src/utils/traffic.js';
import { ensureTraffic, readTraffic, saveTraffic } from '../src/database/traffic.js';
import { saveMetricsHistory, weeklyCleanup } from '../src/database/schema.js';
import { createHistoryTableSql } from '../src/utils/historyFields.js';
import { buildHistoryId } from '../src/database/indexOptimization.js';
import { toBroadcastSamples } from '../src/handlers/update.js';
import { handleServerAPI, handleServersAPI } from '../src/handlers/dashboard.js';
import { APP_PASSWORD_HEADER, generateToken } from '../src/middleware/auth.js';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { MetricsBroadcaster } from '../src/durable/MetricsBroadcaster.js';

const start = Date.UTC(2026, 0, 31, 23, 59);
const boot = start - 3600000;
const sample = (rx, tx, down, up, since = boot) => ({
  net_rx: rx, net_tx: tx, net_rx_monthly: down, net_tx_monthly: up, boot_time: String(since)
});
const totals = row => [row.rx, row.tx];

test('new counters, correction, billing reset, reboot and replay never re-add prior stock', () => {
  let state = advanceTraffic(null, sample(100, 90, 500, 600), start);
  assert.deepEqual(totals(state), [0, 0]);
  state = advanceTraffic(state, sample(110, 99, 9000, 0), start + 2000);
  assert.deepEqual(totals(state), [10, 9]);
  state = advanceTraffic(state, sample(120, 103, 0, 0), start + 60000);
  assert.deepEqual(totals(state), [20, 13]);
  const reboot = sample(2, 106, 0, 0, start + 65000);
  state = advanceTraffic(state, reboot, start + 90000);
  assert.deepEqual(totals(state), [22, 119]);
  for (const ts of [start + 90000, start + 2000]) {
    assert.equal(advanceTraffic(state, sample(999, 999, 0, 0), ts), state);
  }
  assert.equal(advanceTraffic(state, { net_rx: null, net_tx: '' }, start + 100000), state);
  assert.equal(advanceTraffic(state, { net_rx: -1, net_tx: true }, start + 110000), state);
  state = advanceTraffic(state, sample('4', '108', 2, 2, start + 65001), start + 120000);
  assert.deepEqual(totals(state), [24, 121]);
});

test('a re-ordered counter pair and a changed boot clock do not simulate a reboot', () => {
  const initial = advanceTraffic(null, sample(100, 80, 300, 200), start);
  const stale = advanceTraffic(initial, sample(90, 60, 290, 180, boot - 3000), start + 2000);
  const next = advanceTraffic(stale, sample(120, 90, 320, 210, boot + 1000), start + 4000);
  assert.deepEqual(totals(next), [20, 10]);
  const reset = advanceTraffic(next, sample(3, 91, 320, 211), start + 6000);
  assert.deepEqual(totals(advanceTraffic(reset, sample(6, 93, 323, 213), start + 8000)), [23, 13]);
});

test('only the last websocket sample carries the validated boot marker, never a forged checkpoint', () => {
  const forged = { traffic: { rx: 99 }, boot_time: String(boot) };
  const [a, b] = toBroadcastSamples('a', [{ ts: start, metrics: forged }, { ts: start + 2000, metrics: forged }]);
  assert.equal(a.payload.traffic, undefined);
  assert.equal(b.payload.traffic, undefined);
  assert.equal(a.payload.boot_time, undefined);
  assert.equal(b.payload.boot_time, boot);
});

test('D1 seeds once per active partition, survives rotation and archives by visibility exactly once', async t => {
  const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: { DB: 'traffic' } });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  await db.batch([
    db.prepare('CREATE TABLE servers (id TEXT PRIMARY KEY, history_partition_id INTEGER, timestamp INTEGER, is_hidden TEXT, sort_order INTEGER)'),
    db.prepare('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)'),
    db.prepare("INSERT INTO settings VALUES ('servers_optimized', 'true')"),
    db.prepare("INSERT INTO servers VALUES ('a',1,0,'0',0),('b',2,0,'1',1),('c',3,?, '0',2)").bind(start + 1),
    db.prepare(createHistoryTableSql('metrics_history')),
    db.prepare(createHistoryTableSql('metrics_history_old'))
  ]);
  const add = (table, id, partition, rx, tx) => db.prepare(`INSERT INTO ${table}
    (id, server_id, timestamp, net_rx, net_tx, net_rx_monthly, net_tx_monthly, boot_time)
    VALUES (?, ?, ?, 30, 5, ?, ?, ?)`).bind(buildHistoryId(partition, start), id, start, rx, tx, String(boot));
  await db.batch([
    add('metrics_history_old', 'a', 1, 70, 20),
    add('metrics_history', 'a', 1, 100, 40),
    add('metrics_history_old', 'b', 2, 200, 500),
    add('metrics_history', 'c', 3, 999, 999),
    add('metrics_history_old', 'unattributed', 4, 900, 800)
  ]);
  await ensureTraffic(db);
  const visible = () => readTraffic(db, false);
  const all = () => readTraffic(db, true);
  assert.deepEqual(totals((await visible()).live.get('a')), [100, 40]);
  assert.equal((await visible()).live.has('b'), false);
  assert.deepEqual(totals((await all()).live.get('b')), [200, 500]);
  assert.ok(!(await all()).live.get('c')?.rx);
  await saveMetricsHistory(db, 'a', 1, sample(40, 9, 0, 0), '', start + 60000);
  await saveTraffic(db, 'a', 1, sample(500, 50, 0, 0), start + 60000);
  await saveTraffic(db, 'a', 1, sample(400, 40, 0, 0), start);
  assert.deepEqual(totals((await visible()).live.get('a')), [110, 44]);
  const rolled = await weeklyCleanup(db);
  assert.equal(rolled.success, true);
  await saveMetricsHistory(db, 'a', 1, sample(3, 2, 0, 0, start + 61000), '', start + 120000);
  assert.deepEqual(totals((await visible()).live.get('a')), [113, 46]);
  const sys = { is_public: 'true', app_password: 'temporary-test-only' };
  const request = (path, privateView = false) => new Request('https://example.com' + path, {
    headers: privateView ? { [APP_PASSWORD_HEADER]: sys.app_password } : {}
  });
  const list = async isPrivate => (await handleServersAPI(request('/api/servers', isPrivate), { DB: db }, sys)).json();
  assert.equal((await handleServerAPI(request('/api/server?id=b'), { DB: db }, sys)).status, 404);
  assert.equal((await list(false)).servers.some(s => s.id === 'b'), false);
  assert.deepEqual(totals((await list(true)).servers.find(s => s.id === 'b').traffic), [200, 500]);
  const detail = await (await handleServerAPI(request('/api/server?id=a'), { DB: db }, sys)).json();
  assert.deepEqual(totals(detail.traffic), [113, 46]);
  assert.equal(detail.net_rx_monthly, 0);
  assert.equal(detail.net_rx, 3);

  // Last live frame after the normal checkpoint, followed by a disconnect.
  const broadcaster = Object.create(MetricsBroadcaster.prototype);
  const jobs = [], events = {};
  Object.assign(broadcaster, {
    standardAgentWebSockets: new Set(), standardAgentWebSocketCount: 0,
    state: { waitUntil(job) { jobs.push(job); } }, env: { DB: db },
    latestReportUpdates: new Map([['a', { samples: [{ ts: start + 122000, payload: sample(5, 3, 2, 1, start + 61000) }] }]])
  });
  broadcaster._acceptStandardAgentWebSocket({ accept() {}, addEventListener(type, fn) { events[type] = fn; } },
    { authenticated: true, serverId: 'a', historyPartitionId: 1 });
  events.close();
  events.error();
  await Promise.all(jobs);
  assert.equal(jobs.length, 1);
  assert.deepEqual(totals((await visible()).live.get('a')), [115, 47]);
  await db.batch(['a', 'b', 'b'].map(id => db.prepare('DELETE FROM servers WHERE id = ?').bind(id)));
  await saveTraffic(db, 'a', 1, sample(11, 12, 13, 14), start + 130000);
  assert.equal((await visible()).live.has('a'), false);
  assert.deepEqual(totals((await visible()).archive), [115, 47]);
  assert.deepEqual(totals((await all()).archive), [315, 547]);
  const publicAfter = await list(false);
  assert.deepEqual(publicAfter.trafficArchive, { rx: 115, tx: 47 });
  assert.equal(publicAfter.servers.some(s => s.id === 'a'), false);
  assert.deepEqual((await list(true)).trafficArchive, { rx: 315, tx: 547 });
  assert.equal(await db.prepare('SELECT COUNT(*) FROM traffic_totals').first('COUNT(*)'), 0);
  await db.prepare("INSERT INTO servers VALUES ('a',1,?,'0',0)").bind(start + 140000).run();
  await saveTraffic(db, 'a', 1, sample(15, 14, 13, 14), start + 150000);
  assert.deepEqual(totals((await visible()).live.get('a')), [0, 0]);
  assert.deepEqual(totals((await visible()).archive), [115, 47]);
  await Promise.all([2, 1, 3].map(n => saveTraffic(db, 'a', 1, sample(15 + n, 14 + n, n, n), start + 150000 + n * 1000)));
  assert.deepEqual(totals((await visible()).live.get('a')), [3, 3]);
});

test('single and bulk removal include unflushed reports and honor the last visibility', async t => {
  const mf = new Miniflare({ modules: true, script: 'export default {}', d1Databases: { DB: 'archive' } });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  await db.batch([
    db.prepare('CREATE TABLE servers (id TEXT PRIMARY KEY, history_partition_id INTEGER, timestamp INTEGER, is_hidden TEXT)'),
    db.prepare(createHistoryTableSql('metrics_history'))
  ]);
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  await ensureTraffic(db);
  for (const [i, id] of ids.entries()) {
    await db.prepare("INSERT INTO servers VALUES (?,?,0,'0')").bind(id, i + 1).run();
    await saveTraffic(db, id, i + 1, sample(1, 2, 1, 2), start);
  }
  await db.prepare("UPDATE servers SET is_hidden='1' WHERE id=?").bind(ids[2]).run();
  const pending = ids.map((serverId, i) => ({ serverId, samples: [
    { ts: start + 2000, payload: sample(11 + i, 12 + i, 11 + i, 12 + i) }
  ] }));
  const env = { DB: db, METRICS_BROADCASTER: {
    idFromName: id => id, get: () => ({ fetch: async () => Response.json({ updates: pending }) })
  } };
  const sys = { jwt_secret: crypto.randomUUID() };
  const auth = await generateToken(env, sys);
  for (const data of [{ action: 'delete', id: ids[0] }, { action: 'batch_delete', ids: ids.slice(1) }]) {
    const res = await handleAdminAPI(new Request('https://example.com/admin', {
      method: 'POST', headers: { Authorization: 'Bearer ' + auth }, body: JSON.stringify(data)
    }), env, sys);
    assert.equal(res.status, 200);
  }
  assert.deepEqual((await readTraffic(db, false)).archive, { rx: 21, tx: 21 });
  assert.deepEqual((await readTraffic(db, true)).archive, { rx: 33, tx: 33 });
  assert.equal((await readTraffic(db, true)).live.size, 0);
});
