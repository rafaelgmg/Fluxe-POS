import { backendFetch } from './backendApi'

// Retain the same key through ambiguous responses, modal closes and page reloads.
// The storage key contains a hash, never the message body or phone number.
export async function queueChatMessage(customerId, message, orgId) {
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message)))].map(b => b.toString(16).padStart(2,'0')).join('')
  const storageKey = `fluxe-chat-request:${orgId}:${customerId}:${hash}`
  let idempotencyKey
  try {
    idempotencyKey = sessionStorage.getItem(storageKey) || crypto.randomUUID()
    sessionStorage.setItem(storageKey,idempotencyKey)
  } catch { throw new Error('Cannot safely save the send reference on this device. No message was requested.') }
  const read = await backendFetch(`/api/crm/requests/${idempotencyKey}`)
  if (!read.ok) throw new Error('Unable to check the send reference. Retry the same text after connection is restored.')
  const existing = await read.json()
  if (!Object.hasOwn(existing,'message')) throw new Error('Unexpected message status response')
  let result = existing.message
  if (!result) {
    const res = await backendFetch('/api/crm/messages', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({customerId,message,idempotencyKey})})
    result = await res.json()
    if (!res.ok) throw new Error(result.error || 'Unable to queue message. Retry the same text to check its status.')
  }
  if (!result.id || !result.status) throw new Error('Unable to confirm message. Keep the same text to recover its status.')
  // Keep failed/uncertain outcomes tied to the key; never silently resend them.
  if (['failed','uncertain','cancelled','undelivered'].includes(result.status)) {
    throw new Error(`Message status: ${result.status}. Check history before creating another message.`)
  }
  try { sessionStorage.removeItem(storageKey) } catch { /* retaining the key is safe */ }
  return {id:result.id,queued:true,status:result.status,body:result.body || message}
}
