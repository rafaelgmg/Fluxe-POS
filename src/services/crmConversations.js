import { backendFetch } from './backendApi'
import { getCRMAdminToken } from './crmAdminSession'

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
async function page(path,before) {
  const token=getCRMAdminToken()
  if(!token) throw new Error('Sign in through Messaging access to view conversations.')
  const query=new URLSearchParams({limit:'50'})
  if(before) {
    if(!UUID.test(before.beforeId || '') || typeof before.beforeAt!=='string') throw new Error('Invalid history cursor')
    query.set('beforeAt',before.beforeAt);query.set('beforeId',before.beforeId)
  }
  const response=await backendFetch(`${path}?${query}`,{signal:AbortSignal.timeout(10000)})
  if(getCRMAdminToken()!==token) throw new Error('Messaging session changed. Sign in again.')
  if(!response.ok) throw new Error(response.status===401||response.status===403
    ? 'Messaging session expired or permission denied. Sign in again.'
    : response.status===503 ? 'Conversation service unavailable. Try again after the backend is enabled.'
    : 'Unable to load this conversation.')
  const result=await response.json()
  if(getCRMAdminToken()!==token) throw new Error('Messaging session changed. Sign in again.')
  if(!Array.isArray(result.items) || !Object.hasOwn(result,'nextCursor')) throw new Error('Invalid conversation response')
  return result
}
export const fetchConversations=before=>page('/api/crm/conversations',before)
export async function markConversationRead(id,eventIds) {
  const token=getCRMAdminToken()
  if(!token||!UUID.test(id||'')) throw new Error('Messaging session required')
  const response=await backendFetch(`/api/crm/conversations/${id}/read`,{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({eventIds}),signal:AbortSignal.timeout(10000)})
  if(getCRMAdminToken()!==token||!response.ok) throw new Error('Unable to save read status. Try again.')
}
export async function fetchConversationHistory(id,before) {
  if(!UUID.test(id || '')) throw new Error('Invalid conversation ID')
  const result=await page(`/api/crm/conversations/${id}/messages`,before)
  return {items:result.items.map(e=>({...e.message,createdAt:e.message.created_at,eventId:e.id})),nextCursor:result.nextCursor}
}

// Local customer is presentation only. Never infer a customer association by phone.
export function conversationCustomer(conversation,customers) {
  const linked=customers.find(c=>c.supabaseId && c.supabaseId===conversation.latest_message?.customer_id)
  return linked || {id:`conversation:${conversation.id}`,firstName:'Unknown customer',lastName:'',
    phone:conversation.remote_phone,purchases:[],smsConsentStatus:'unknown'}
}
export function sameSMSPhone(a,b) {
  const normalize=value=>{
    if(!/^[+0-9 ().-]+$/.test(value||'')) return null
    const digits=value.replace(/\D/g,'')
    return /^1?[2-9][0-9]{2}[2-9][0-9]{6}$/.test(digits)?(digits.length===10?'1'+digits:digits):null
  }
  const left=normalize(a);return !!left&&left===normalize(b)
}
