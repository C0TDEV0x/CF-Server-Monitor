import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'vite'
import { getBillingPeriodTraffic } from '../src/frontend/utils/server.js'

test('billing totals add visible monthly directions independently of quotas and uptime', () => {
  const first = { net_rx_monthly: '700', net_tx_monthly: 120, traffic_calc_type: 'ul', net_rx: 700, net_tx: 120 }
  const offline = { net_rx_monthly: 50, net_tx_monthly: '200', traffic_calc_type: 'max', last_updated: 0 }
  const uncapped = { net_rx_monthly: 10, net_tx_monthly: 20, traffic_limit: null }
  const visible = [first, offline, uncapped]
  assert.deepEqual(getBillingPeriodTraffic(visible), { rx: 760, tx: 340 })
  first.net_rx = first.net_tx = 0
  assert.deepEqual(getBillingPeriodTraffic(visible), { rx: 760, tx: 340 })
  assert.deepEqual(getBillingPeriodTraffic([first]), { rx: 700, tx: 120 })
  first.net_rx_monthly = first.net_tx_monthly = 0
  assert.deepEqual(getBillingPeriodTraffic(visible), { rx: 60, tx: 220 })
})

test('missing and invalid billing counters do not affect the other direction', () => {
  assert.deepEqual(getBillingPeriodTraffic([]), { rx: 0, tx: 0 })
  const rows = [{ net_rx_monthly: 12, net_tx_monthly: null }, {}, { net_rx_monthly: 'invalid', net_tx_monthly: '7' }]
  assert.deepEqual(getBillingPeriodTraffic(rows), { rx: 12, tx: 7 })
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
    const { useServerCardData } = await vite.ssrLoadModule('/src/frontend/composables/useServerCardData.js')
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
