// No backend calls: exercise the actual date, dashboard and commission helpers.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { build } from 'esbuild'
import { businessDayStart, businessDayEnd, businessDateKey, businessRange } from '../src/utils/businessDate.js'

if (!process.argv.includes('--child')) {
  for (const TZ of ['America/Los_Angeles', 'America/Sao_Paulo', 'America/Manaus', 'UTC', 'Asia/Tokyo']) {
    const result = spawnSync(process.execPath, [import.meta.filename, '--child'], {
      env: { ...process.env, TZ }, encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    console.log(`PASS ${TZ}: ${result.stdout.trim()}`)
  }
} else {
  globalThis.window = { addEventListener() {}, dispatchEvent() {} }
  globalThis.localStorage = { getItem() { return null }, setItem() {} }
  const bundled = await build({
    stdin: { contents: `export { filterSales } from './src/services/dashboardService.js';
      export { calcPeriodCommission } from './src/utils/commissionEngine.js';`, resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'esm', define: { 'import.meta.env': '{}' },
  })
  const { filterSales, calcPeriodCommission } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'))
    .catch(error => { console.error(error.message); process.exit(1) })
  assert.equal(businessDayStart('2026-11-07').toISOString(), '2026-11-07T08:00:00.000Z')
  assert.equal(businessDayEnd('2026-11-07').toISOString(), '2026-11-08T07:59:59.999Z')
  assert.equal(businessDateKey('2026-11-08T04:30:00Z'), '2026-11-07')
  assert.equal(+businessDayEnd('2026-03-08') - +businessDayStart('2026-03-08') + 1, 23 * 3600000)
  assert.equal(+businessDayEnd('2026-11-01') - +businessDayStart('2026-11-01') + 1, 25 * 3600000)
  assert.ok(Number.isNaN(+businessDayStart('2026-02-30')))
  assert.ok(Number.isNaN(+businessDayEnd('')))
  const range = { from: businessDayStart('2026-11-07'), to: businessDayEnd('2026-11-07') }
  // Synthetic invoices reproduce the reported delta; these are NOT production evidence.
  const sales = [
    { number: 1, timestamp: '2026-11-07T20:00:00Z', subtotal: 889, items: [] },
    { number: 2, timestamp: '2026-11-08T04:30:00Z', subtotal: 168.14, items: [] },
    { number: 3, timestamp: '2026-11-08T08:00:00Z', subtotal: 50, items: [] },
    { number: 4, timestamp: '2026-11-07T07:59:59.999Z', subtotal: 25, items: [] },
  ]
  const selected = filterSales(sales, range)
  assert.deepEqual(selected.map(s => s.number), [1, 2])
  assert.equal(selected.reduce((sum, s) => sum + s.subtotal, 0).toFixed(2), '1057.14')
  const commission = calcPeriodCommission(selected, {})
  assert.deepEqual(Object.keys(commission.dayTierMap), ['2026-11-07'])
  assert.equal(commission.dayTierMap['2026-11-07'].subtotal.toFixed(2), '1057.14')
  assert.equal(businessDateKey(businessRange('month', new Date('2026-12-01T03:00:00Z')).from), '2026-11-01')
  assert.equal(businessDateKey(businessRange('yesterday', new Date('2026-11-02T20:00:00Z')).from), '2026-11-01')
  console.log('same invoices, daily totals and commission grouping; DST and month boundaries')
}
