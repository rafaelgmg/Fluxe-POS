import test from 'node:test'
import assert from 'node:assert/strict'
import { checkCRMAvailability } from '../src/services/crmAvailability.js'
const response = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body })
const check = (status, config) => checkCRMAvailability(async path => path === '/api/status' ? status : config)
test('connected account without CRM permission is not shown as offline', async () => {
  const state = await check(response(200), response(403))
  assert.equal(state.online, true)
  assert.equal(state.canSend, false)
  assert.match(state.message, /permission/)
})
test('receiving-only chat cannot send', async () => {
  const state = await check(response(200), response(200, { enabled: true, sendingEnabled: false }))
  assert.equal(state.online, true)
  assert.equal(state.canSend, false)
  assert.match(state.message, /Sending is disabled/)
})
test('pilot sending exposes restriction', async () => {
  const state = await check(response(200), response(200, { enabled: true, sendingEnabled: true, testOnly: true }))
  assert.equal(state.canSend, true)
  assert.match(state.message, /test number/)
})
test('expired sessions and failed checks do not enable sending', async () => {
  assert.match((await check(response(401))).message, /Sign in/)
  assert.equal((await check(response(200), response(200, {}))).canSend, false)
  assert.equal((await check(response(200), response(503))).canSend, false)
  const failed = await checkCRMAvailability(async () => { throw new Error('network') })
  assert.equal(failed.online, false)
  assert.equal(failed.canSend, false)
})
test('legacy configuration retains the existing send path', async () => {
  assert.equal((await check(response(200), response(200, { enabled: false, sendingEnabled: false }))).canSend, true)
})
