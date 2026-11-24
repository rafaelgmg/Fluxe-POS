import { useEffect, useState } from 'react'
import { clearCRMAdminSession, getCRMAdminToken, signInCRMAdmin } from '../services/crmAdminSession'

export default function CRMAdminAccess() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [connected, setConnected] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const timer = setInterval(() => setConnected(!!getCRMAdminToken()), 1000)
    return () => { clearInterval(timer); clearCRMAdminSession() }
  }, [])
  async function submit(event) {
    event.preventDefault(); setBusy(true); setError('')
    try { await signInCRMAdmin(email, password); setConnected(true) }
    catch (e) { setError(e.message) }
    finally { setPassword(''); setBusy(false) }
  }
  return <div style={{ padding: 12, color: '#fff', background: '#182439' }}>
    {connected ? <><span>Administrator messaging session · expires within 15 minutes </span><button onClick={() => { clearCRMAdminSession(); setConnected(false) }}>Sign out of messaging</button></> :
      <form onSubmit={submit} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <span>Admin access to messaging</span>
        <input aria-label="Administrator email" type="email" autoComplete="username" placeholder="Administrator email" value={email} onChange={e => setEmail(e.target.value)} required />
        <input aria-label="Administrator password" type="password" autoComplete="current-password" placeholder="Password" value={password} onChange={e => setPassword(e.target.value)} required />
        <button disabled={busy}>{busy ? 'Signing in…' : 'Sign in to messaging'}</button>
      </form>}
    {error && <div role="alert">{error}</div>}
  </div>
}
