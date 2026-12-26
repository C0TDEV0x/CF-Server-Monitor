import { HISTORY_PARTITION_MULTIPLIER } from './indexOptimization.js';
import { advanceTraffic, counter } from '../utils/traffic.js';

const initialized = new WeakSet();

// One indexed lookup per partition. The current period already covers its
// retained samples, so never sum the history rows or add the NIC balance.
function seedFrom(table) {
  return `INSERT OR IGNORE INTO traffic_totals
    (server_id, ts, raw_rx, raw_tx, month_rx, month_tx, boot, rx, tx)
    SELECT s.id, h.timestamp, h.net_rx, h.net_tx, h.net_rx_monthly, h.net_tx_monthly,
      CAST(h.boot_time AS INTEGER), h.net_rx_monthly, h.net_tx_monthly
    FROM servers s CROSS JOIN ${table} h ON h.id = (
      SELECT id FROM ${table}
      WHERE id >= s.history_partition_id * ${HISTORY_PARTITION_MULTIPLIER}
        AND id < (s.history_partition_id + 1) * ${HISTORY_PARTITION_MULTIPLIER}
      ORDER BY id DESC LIMIT 1
    )
    WHERE h.server_id = s.id AND h.timestamp >= s.timestamp AND s.history_partition_id > 0
      AND h.net_rx >= 0 AND h.net_tx >= 0 AND h.net_rx_monthly >= 0 AND h.net_tx_monthly >= 0`;
}

export async function ensureTraffic(db) {
  if (initialized.has(db)) return;
  const { results } = await db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('traffic_totals', 'metrics_history', 'metrics_history_old')`).all();
  const has = name => results.some(row => row.name === name);
  if (!has('traffic_totals')) {
    // The archive and deletion trigger are installed in the same transaction
    // as the initial balances. Neither depends on the weekly history tables.
    const statements = [
      `CREATE TABLE IF NOT EXISTS traffic_totals (
        server_id TEXT PRIMARY KEY, ts INTEGER NOT NULL,
        raw_rx INTEGER NOT NULL, raw_tx INTEGER NOT NULL, month_rx INTEGER NOT NULL, month_tx INTEGER NOT NULL,
        boot INTEGER NOT NULL, rx INTEGER NOT NULL, tx INTEGER NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS traffic_archive (
        hidden INTEGER PRIMARY KEY, rx INTEGER NOT NULL, tx INTEGER NOT NULL)`,
      `CREATE TRIGGER IF NOT EXISTS archive_traffic BEFORE DELETE ON servers BEGIN
        INSERT INTO traffic_archive (hidden, rx, tx)
        SELECT CASE WHEN OLD.is_hidden = '0' THEN 0 ELSE 1 END, rx, tx
        FROM traffic_totals WHERE server_id = OLD.id
        ON CONFLICT(hidden) DO UPDATE SET rx = rx + excluded.rx, tx = tx + excluded.tx;
        DELETE FROM traffic_totals WHERE server_id = OLD.id;
      END`
    ];
    if (has('metrics_history')) statements.push(seedFrom('metrics_history'));
    if (has('metrics_history_old')) statements.push(seedFrom('metrics_history_old'));
    await db.batch(statements.map(sql => db.prepare(sql)));
  }
  initialized.add(db);
}

export async function saveTraffic(db, id, partition, metrics, ts) {
  if (counter(metrics.net_rx) === null || counter(metrics.net_tx) === null) return;
  await ensureTraffic(db);
  // A delayed POST can race a WebSocket flush or a deletion. Only replace
  // the snapshot we read, and never recreate a deleted server's balance.
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await db.prepare(`SELECT t.* FROM servers s LEFT JOIN traffic_totals t ON t.server_id = s.id
      WHERE s.id = ? AND s.history_partition_id = ? AND s.timestamp <= ?`).bind(id, partition, ts).first();
    if (!current) return;
    const previous = current.ts ? current : null;
    const next = advanceTraffic(previous, metrics, ts);
    if (previous === next) return;
    const result = await db.prepare(`INSERT INTO traffic_totals
        (server_id, ts, raw_rx, raw_tx, month_rx, month_tx, boot, rx, tx)
      SELECT id, ?, ?, ?, ?, ?, ?, ?, ? FROM servers
      WHERE id = ? AND history_partition_id = ? AND timestamp <= ?
      ON CONFLICT(server_id) DO UPDATE SET
        ts=excluded.ts, raw_rx=excluded.raw_rx, raw_tx=excluded.raw_tx,
        month_rx=excluded.month_rx, month_tx=excluded.month_tx, boot=excluded.boot,
        rx=excluded.rx, tx=excluded.tx
      WHERE traffic_totals.ts = ?`)
      .bind(next.ts, next.raw_rx, next.raw_tx, next.month_rx, next.month_tx, next.boot,
        next.rx, next.tx, id, partition, ts, previous?.ts ?? -1).run();
    if (result.meta.changes) return;
  }
  throw new Error('Concurrent traffic updates did not settle');
}

export async function readTraffic(db, includeHidden, id = null) {
  await ensureTraffic(db);
  const queries = [db.prepare(`SELECT s.id, t.ts, t.raw_rx, t.raw_tx, t.month_rx, t.month_tx, t.boot, t.rx, t.tx
      FROM servers s LEFT JOIN traffic_totals t ON t.server_id = s.id
      WHERE (? OR s.is_hidden = '0') AND (? IS NULL OR s.id = ?)`).bind(+includeHidden, id, id)];
  if (!id) queries.push(db.prepare(`SELECT COALESCE(SUM(rx),0) AS rx, COALESCE(SUM(tx),0) AS tx
    FROM traffic_archive WHERE ? OR hidden = 0`).bind(+includeHidden));
  const [rows, archived] = await db.batch(queries);
  return {
    live: new Map(rows.results.map(({ id, ...row }) => [id, row.ts ? row : null])),
    archive: archived?.results[0]
  };
}
