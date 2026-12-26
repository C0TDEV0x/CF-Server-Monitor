/**
 * 月流量告警共用工具
 * - 规范化：limit(GB) 与阈值百分比，读写两侧唯一入口，避免 "1000"/"1000.0"/1000 之类
 *   字符串/浮点格式差异导致相等判定失真。
 * - getTrafficUsageBytes：与前端 useServerCardData.getTrafficUsageBytes 算法逐一对齐
 *   （total/ul/dl/max，GB = 1024³）。
 */

export const GB = 1024 * 1024 * 1024;

// 规范化 traffic_limit（单位 GB）：有限正数否则 0
export function normalizeTrafficLimitGb(value) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// 规范化阈值百分比：整数并夹取到 0..100
export function normalizePct(value) {
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

// 逐台月流量告警阈值三态规范化：
// - null / undefined / ''（未设置）→ null：跟随全局阈值
// - 其余（含显式 0）→ 夹取到 0..100 的整数：0 = 该服务器显式关闭告警
export function normalizePctOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : parseInt(value, 10);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

// 按计算类型取当月已用字节
export function getTrafficUsageBytes(rxMonthly, txMonthly, calcType) {
  const rx = parseFloat(rxMonthly) || 0;
  const tx = parseFloat(txMonthly) || 0;
  switch (calcType) {
    case 'dl': return rx;
    case 'ul': return tx;
    case 'max': return Math.max(rx, tx);
    default: return rx + tx; // total
  }
}

export function counter(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

// The Worker and the live UI advance the same checkpoint. Quota adjustments
// never contribute bytes. A clock correction alone is not evidence of a boot.
export function advanceTraffic(previous, metrics, ts) {
  if (!Number.isFinite(ts) || ts <= (previous?.ts ?? 0)) return previous;
  const raw_rx = counter(metrics.net_rx);
  const raw_tx = counter(metrics.net_tx);
  if (raw_rx === null || raw_tx === null) return previous;
  const month_rx = counter(metrics.net_rx_monthly) ?? previous?.month_rx ?? 0;
  const month_tx = counter(metrics.net_tx_monthly) ?? previous?.month_tx ?? 0;
  const boot = counter(metrics.boot_time) || previous?.boot || 0;
  const next = { ts, raw_rx, raw_tx, month_rx, month_tx, boot, rx: 0, tx: 0 };
  if (!previous) return next;

  const reboot = boot > previous.ts && boot <= ts && previous.boot > 0;
  // Replayed reports can have a newer timestamp but older counters in both
  // directions. Do not lower the baseline and count the same bytes again.
  if (!reboot && raw_rx < previous.raw_rx && raw_tx < previous.raw_tx &&
      month_rx < previous.month_rx && month_tx < previous.month_tx) return previous;
  next.rx = previous.rx + (reboot ? raw_rx : Math.max(0, raw_rx - previous.raw_rx));
  next.tx = previous.tx + (reboot ? raw_tx : Math.max(0, raw_tx - previous.raw_tx));
  return next;
}
