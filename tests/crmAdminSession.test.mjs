import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
let source = await readFile(new URL('../src/services/crmAdminSession.js', import.meta.url), 'utf8')
source = source.replace("import { getClientConfig } from './clientConfig'", "const getClientConfig = () => ({machineEmail:'machine@example.com',supabaseUrl:'https://auth.example.com',supabaseAnonKey:'public'})")
source = source.replace('import.meta.env.VITE_SERVER_URL', "'https://backend.example.com'")
const session = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
test('individual admin session rejects machine and non-admin; clears and cancels pending login', async () => {
  const original = globalThis.fetch
  let role = 'crm_agent', enrolled = true, finish
  globalThis.fetch = async url => url.includes('/auth/') ? {ok:true,json:async()=>({user:{app_metadata:{backend_role:role,crm_admin:enrolled}},access_token:'admin-token',expires_in:3600})} : {ok:true}
  try {
    await assert.rejects(session.signInCRMAdmin('machine@example.com','password'))
    await assert.rejects(session.signInCRMAdmin('admin@example.com','password'))
    role='admin'; enrolled=false
    await assert.rejects(session.signInCRMAdmin('admin@example.com','password'))
    enrolled=true
    await session.signInCRMAdmin('admin@example.com','password')
    assert.equal(session.getCRMAdminToken(),'admin-token')
    const now = Date.now
    Date.now = () => now()+901000
    assert.equal(session.getCRMAdminToken(),null)
    Date.now = now
    session.clearCRMAdminSession()
    assert.equal(session.getCRMAdminToken(),null)
    globalThis.fetch = () => new Promise(resolve => { finish=resolve })
    const pending=session.signInCRMAdmin('admin@example.com','password')
    session.clearCRMAdminSession()
    finish({ok:false})
    await assert.rejects(pending)
    assert.equal(session.getCRMAdminToken(),null)
  } finally { globalThis.fetch=original; session.clearCRMAdminSession() }
})
