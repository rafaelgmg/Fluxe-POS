import { getClientConfig } from './clientConfig'

// Separate from the shared POS session. No password or token is persisted.
let session = null
let generation = 0
export function clearCRMAdminSession() { generation++; session = null }
export function getCRMAdminToken() {
  if (!session || Date.now() >= session.expires) { session = null; return null }
  return session.token
}
export async function signInCRMAdmin(email, password) {
  clearCRMAdminSession()
  const attempt = generation
  const c = getClientConfig()
  if (!email || email.trim().toLowerCase() === (c.machineEmail || '').trim().toLowerCase()) {
    throw new Error('Use an individual administrator account, not the register account.')
  }
  const response = await fetch(`${c.supabaseUrl.replace(/\/$/, '')}/auth/v1/token?grant_type=password`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { apikey: c.supabaseAnonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: email.trim(), password }),
  })
  if (!response.ok) throw new Error('Unable to sign in. Check your administrator credentials.')
  const data = await response.json()
  const meta = data.user?.app_metadata
  if (meta?.backend_role !== 'admin' || meta?.crm_admin !== true || !data.access_token) {
    throw new Error('This account is not authorized for administrator messaging.')
  }
  const server = (import.meta.env.VITE_SERVER_URL || 'http://localhost:3001').replace(/\/$/, '')
  const verified = await fetch(`${server}/api/crm/config`, {
    headers: { Authorization: `Bearer ${data.access_token}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
  })
  if (!verified.ok) throw new Error('The backend could not authorize this administrator.')
  if (attempt !== generation) throw new Error('Sign-in cancelled.')
  const lifetime = Math.min(Number(data.expires_in) || 0, 900)
  if (lifetime <= 0) throw new Error('Invalid session expiry.')
  session = { token: data.access_token, expires: Date.now() + lifetime * 1000 }
}
