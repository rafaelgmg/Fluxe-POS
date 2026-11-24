// Read-only checks. Connection, permission and sending are separate states.
export async function checkCRMAvailability(request) {
  const blocked = (message, online = true) => ({ online, canSend: false, message })
  try {
    const status = await request('/api/status', { signal: AbortSignal.timeout(10000) })
    if (status.status === 401) return blocked('Session expired. Sign in again to use messaging.')
    if (status.status === 403) return blocked('This account cannot access the backend. Check its organization.')
    if (!status.ok) return blocked('Backend unavailable. Messaging will be checked again automatically.', false)
    const config = await request('/api/crm/config', { signal: AbortSignal.timeout(10000) })
    if (config.status === 401) return blocked('Session expired. Sign in again to use messaging.')
    if (config.status === 403) return blocked('Backend connected. This account needs CRM messaging permission.')
    if (!config.ok) return blocked('Backend connected, but messaging configuration could not be verified.')
    const data = await config.json()
    if (typeof data.enabled !== 'boolean' || typeof data.sendingEnabled !== 'boolean') {
      return blocked('Backend connected, but messaging configuration could not be verified.')
    }
    if (data.enabled && !data.sendingEnabled) return blocked('Chat receiving is enabled. Sending is disabled in the backend.')
    return { online: true, canSend: true, message: data.enabled && data.testOnly ? 'SMS sending is restricted to the configured test number.' : '' }
  } catch {
    return blocked('Unable to verify backend access. Check your connection and session; retrying automatically.', false)
  }
}
