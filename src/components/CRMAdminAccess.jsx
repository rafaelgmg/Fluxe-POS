import { useEffect, useRef, useState } from 'react'
import { clearCRMAdminSession, getCRMAdminToken, signInCRMAdmin } from '../services/crmAdminSession'

export default function CRMAdminAccess() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [connected, setConnected] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const dialog = useRef(null)
  useEffect(() => {
    const timer = setInterval(() => setConnected(!!getCRMAdminToken()), 1000)
    return () => { clearInterval(timer); clearCRMAdminSession() }
  }, [])
  async function submit(event) {
    event.preventDefault(); setBusy(true); setError('')
    try { await signInCRMAdmin(email, password); setConnected(true); dialog.current?.close() }
    catch (e) { setError(e.message) }
    finally { setPassword(''); setBusy(false) }
  }
  return <div className="crm-admin-access">
    {connected ? <><span title="Messaging session expires within 15 minutes">Admin session</span><button onClick={() => { clearCRMAdminSession(); setConnected(false) }}>Sign out of messaging</button></> : <button onClick={()=>dialog.current?.showModal()}>Messaging access</button>}
    <dialog ref={dialog} className="crm-auth-dialog" onClose={()=>setPassword('')}>
      <h2>Administrator messaging access</h2>
      <p>Sign in with your individual account to send messages. The session expires within 15 minutes.</p>
      <form onSubmit={submit} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input aria-label="Administrator email" type="email" autoComplete="username" placeholder="Administrator email" value={email} onChange={e => setEmail(e.target.value)} required />
        <input aria-label="Administrator password" type="password" autoComplete="current-password" placeholder="Password" value={password} onChange={e => setPassword(e.target.value)} required />
        <button disabled={busy}>{busy ? 'Signing in…' : 'Sign in to messaging'}</button>
        <button type="button" onClick={()=>dialog.current?.close()}>Close</button>
      </form>
      {error && <div role="alert">{error}</div>}
    </dialog>
  </div>
}
