import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { getLifetimeTraffic, liveTrafficFields } from '../src/frontend/utils/server.js'

test('lifetime totals include offline, uncapped and archived traffic independently of quota resets', () => {
  const first = { traffic: { rx: 700, tx: 120 }, net_rx_monthly: 30, net_tx_monthly: 10, net_rx: 700, net_tx: 120 }
  const offline = { traffic: { rx: 50, tx: 200 }, last_updated: 0 }
  const uncapped = { traffic: { rx: 10, tx: 20 }, traffic_limit: null }
  const archive = { rx: 5, tx: 6 }
  const visible = [first, offline, uncapped]
  assert.deepEqual(getLifetimeTraffic(visible, archive), { rx: 765, tx: 346 })
  first.net_rx = first.net_tx = 0
  first.net_rx_monthly = first.net_tx_monthly = 0
  assert.deepEqual(getLifetimeTraffic(visible, archive), { rx: 765, tx: 346 })
  assert.deepEqual(getLifetimeTraffic([], archive), archive)
})

test('missing and invalid lifetime counters do not affect the other direction', () => {
  assert.deepEqual(getLifetimeTraffic([]), { rx: 0, tx: 0 })
  assert.equal(getLifetimeTraffic([], null), null)
  const rows = [{ traffic: { rx: 12, tx: null } }, {}, { traffic: { rx: 'invalid', tx: '7' } }]
  assert.deepEqual(getLifetimeTraffic(rows), { rx: 12, tx: 7 })
})

test('stale live replay cannot rewind a monthly reset or synthesize unavailable totals', () => {
  const previous = { raw_rx: 3, raw_tx: 1, ts: 200, boot: 50, rx: 500, tx: 400, month_rx: 0, month_tx: 0 }
  const old = { net_rx: 400, net_tx: 300, net_rx_monthly: 800, net_tx_monthly: 700 }
  const stale = liveTrafficFields(previous, old, 150)
  assert.equal(stale.traffic, previous)
  assert.equal(stale.net_rx_monthly, 0)
  assert.equal(stale.net_tx_monthly, 0)
  assert.equal(liveTrafficFields(undefined, old, 300).traffic, undefined)
  assert.deepEqual(liveTrafficFields(previous, { cpu: 40 }, 400), { traffic: previous })
})

const storage = new Map()
globalThis.localStorage = {
  getItem: key => storage.get(key) || null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key)
}
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { language: 'en', languages: ['en'] }
})
globalThis.window = {
  location: { origin: 'http://localhost:8787', protocol: 'http:', host: 'localhost:8787', pathname: '/' },
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
}

test('server card distinguishes no samples from a failed probe', async () => {
  const vite = await createServer({
    configFile: false,
    logLevel: 'error',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true }
  })

  try {
    const { useServerCardData, getTrafficUsageBytes } = await vite.ssrLoadModule('/src/frontend/composables/useServerCardData.js')
    const { setLanguage } = await vite.ssrLoadModule('/src/frontend/utils/i18n.js')
    const makeCard = server => useServerCardData({
      server: {
        id: 'server-1',
        name: 'Test server',
        ping: [],
        loss: [],
        ...server
      },
      sysConfig: {
        show_three_net_details: true,
        latency_window: { points: 3, hours: 1 }
      }
    })

    const counters = { traffic: { rx: 4096, tx: 2048 }, net_rx: 0, net_tx: 0, net_rx_monthly: 80, net_tx_monthly: 40 }
    const card = makeCard(counters)
    assert.equal(card.totalRx.value, '4 KB')
    assert.equal(card.totalTx.value, '2 KB')
    for (const [traffic_calc_type, expected] of Object.entries({ dl: 80, ul: 40, max: 80, total: 120 })) {
      assert.equal(getTrafficUsageBytes({ ...counters, traffic_calc_type }), expected)
      assert.equal(getTrafficUsageBytes({ ...counters, traffic_calc_type, net_rx_monthly: 0, net_tx_monthly: 0 }), 0)
    }
    const noSample = makeCard({ ping_ct: null, loss_ct: null })
    assert.equal(noSample.threeNetDetails.value[0].latestPing, null)
    assert.equal(noSample.formatPingValue(null, null), 'No samples')
    assert.equal(noSample.formatLossValue(null), 'No samples')
    assert.equal(noSample.getPingColor(null, null), 'rgba(255, 255, 255, 0.08)')

    const failedProbe = makeCard({ ping_ct: null, loss_ct: 100 })
    assert.equal(failedProbe.formatPingValue(null, 100), 'TIMEOUT')
    assert.equal(failedProbe.formatLossValue(100), '100%')
    assert.equal(failedProbe.getPingColor(null, 100), 'var(--accent-red)')

    const zeroLoss = makeCard({ ping_ct: 42, loss_ct: 0 })
    assert.equal(zeroLoss.formatPingValue(42, 0), '42ms')
    assert.equal(zeroLoss.formatLossValue(0), '0%')
    assert.equal(zeroLoss.getLossColor(0), 'var(--accent-green)')

    const emptyBucket = makeCard({
      ping_ct: 42,
      loss_ct: 0,
      ping: [{ ts: 1, ct: null }],
      loss: [{ ts: 1, ct: null }]
    })
    assert.match(emptyBucket.threeNetDetails.value[0].points[0].pingTooltip, /No samples/)
    assert.doesNotMatch(emptyBucket.threeNetDetails.value[0].points[0].pingTooltip, /Offline/)
    assert.equal(emptyBucket.threeNetDetails.value[0].points[0].pingColor, 'rgba(255, 255, 255, 0.08)')

    for (const [lang, text] of [['zh', '无样本'], ['zh-TW', '無樣本'], ['ja', 'サンプルなし']]) {
      assert.equal(await setLanguage(lang), true)
      assert.equal(noSample.formatPingValue(null, null), text)
      assert.equal(noSample.formatLossValue(null), text)
    }
    await setLanguage('en')
  } finally {
    await vite.close()
  }
})
