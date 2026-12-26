import { ThemeProvider } from '../src/theme/ThemeContext'
import { clearCRMAdminSession, getCRMAdminToken, signInCRMAdmin } from '../src/services/crmAdminSession'
import CRMInbox from '../src/components/CRMInbox'
import { setOrgIdCache } from '../src/services/supabaseRead'
import CRMConversation from '../src/components/CRMConversation'
import { DARK, LIGHT } from '../src/theme/themes'
import React from 'react'
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'
import {queueChatMessage} from '../src/services/crmMessaging'
import CRMPanel from '../src/components/CRMPanel'
import ServerCampaignSMS from '../src/components/ServerCampaignSMS'
const check=(v,m)=>{if(!v)throw new Error(m)}
const settle=()=>new Promise(r=>setTimeout(r,30))
const conversationId='11111111-1111-4111-8111-111111111111'
export async function runActivity(mode='dark'){
 localStorage.setItem('fluxe-theme-v1',mode)
 const originalFetch=window.fetch,originalBackend=window.receiptBackend
 localStorage.setItem('fluxe-client-config-v1',JSON.stringify({supabaseUrl:'https://fixture.invalid',supabaseAnonKey:'public',machineEmail:'machine@fixture.invalid'}))
 window.fetch=async()=>({ok:true,json:async()=>({access_token:'activity-admin',expires_in:3600,user:{app_metadata:{backend_role:'admin',crm_admin:true}}})})
 await signInCRMAdmin('admin@fixture.invalid','fixture')
 const host=document.body.appendChild(document.createElement('div')),root=createRoot(host)
 const customer={id:'fixture',supabaseId:conversationId,firstName:'Alice',phone:'7025550002',smsConsentStatus:'opted_in'}
 const clicks=async label=>{const b=[...host.querySelectorAll('button')].find(b=>b.textContent.includes(label));check(b&&!b.disabled,'Missing enabled '+label);flushSync(()=>b.click());await settle()}
 let posts=[],read=[]
 try{
  window.receiptBackend=async(path,options={})=>{
   if(options.method==='POST'){posts.push(JSON.parse(options.body));if(posts.length===1)throw Error('Response lost');return {ok:true,json:async()=>({id:posts[0].id})}}
   return {ok:true,json:async()=>path.endsWith('/config')?{enabled:true,sendingEnabled:true,workerEnabled:true,testOnly:true}:{items:[],nextCursor:null}}
  }
  flushSync(()=>root.render(<ThemeProvider><ServerCampaignSMS customers={[customer]} initialSelected={['fixture']} initialMessage="Hello"/></ThemeProvider>));await settle()
  check(getComputedStyle(host.querySelector('.crm-server-campaigns')).backgroundColor===(mode==='dark'?'rgb(13, 21, 38)':'rgb(255, 255, 255)'),'Campaign theme mismatch')
  check(host.querySelector('.crm-server-campaigns').scrollWidth<=innerWidth,'Campaign horizontal overflow')
  const input=host.querySelector('input')
  const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set
  flushSync(()=>{setter.call(input,'Fixture campaign');input.dispatchEvent(new Event('input',{bubbles:true}))});await settle()
  await clicks('Confirm queue now');check(host.textContent.includes('Response lost'),'Unknown result not shown')
  await clicks('Check / retry');check(posts.length===2&&posts[0].id===posts[1].id,'Retry changed campaign key')
  check(host.textContent.includes('Saved on server'),'Campaign save not displayed')
  flushSync(()=>root.render(<ThemeProvider><CRMConversation customer={customer} onMarkRead={async ids=>{read=ids}}
   onGetSMSHistory={async()=>({items:[{id:'a',eventId:conversationId,createdAt:'2026-12-06T10:00:00Z',body:'Incoming',direction:'inbound',status:'received'},
    {id:'b',createdAt:'2026-12-06T11:00:00Z',body:'Receipt',origin:'receipt',author_name:'Test Admin',direction:'outbound',status:'sent'}],nextCursor:null})}/></ThemeProvider>));await settle()
  check(host.textContent.includes('Test Admin'),'Author not displayed');await clicks('Mark loaded messages read')
  check(read.length===1&&read[0]===conversationId,'Read tracking used message instead of event IDs')
  check([...host.querySelectorAll('button')].find(b=>b.textContent.includes('Mark loaded')).disabled,'Read action not acknowledged')
  return 'campaign lost-response idempotency, server persistence notice, author labels and explicit per-actor read interaction'
 }finally{root.unmount();host.remove();window.fetch=originalFetch;window.receiptBackend=originalBackend;clearCRMAdminSession()}
}
function inboxBackend(customer,history) {
 return async path=>({ok:true,json:async()=>path.includes('/messages?')?
  {items:(await history(customer)).map(m=>({id:m.id,occurred_at:m.createdAt,message:{...m,created_at:m.createdAt}})),nextCursor:null}:
  {items:[{id:conversationId,created_at:'2026-11-24T12:00:00Z',channel:'sms',remote_phone:'+1'+customer.phone.replace(/\D/g,'').slice(-10),local_phone:'+17025550000',
   latest_message:{customer_id:customer.supabaseId,body:'Latest preview',created_at:'2026-11-24T12:00:00Z'}}],nextCursor:null}})
}
export async function run() {
  const results=[]
  let posts=0,stored=null,requestKey
  window.receiptBackend=async (path,options={})=>{
    if(options.method==='POST') {
      posts++;requestKey=JSON.parse(options.body).idempotencyKey
      stored={id:'fixture-message',status:'queued',body:'Hello'}
      throw new Error('Lost response after commit')
    }
    if(requestKey)check(path.endsWith(requestKey),'Retry lost its idempotency reference')
    return {ok:true,json:async()=>({message:stored})}
  }
  try {await queueChatMessage('fixture-customer','Hello','fixture-org');throw new Error('Expected lost response')} catch(e) {check(e.message.includes('Lost response'),'Unexpected failure')}
  const recovered=await queueChatMessage('fixture-customer','Hello','fixture-org')
  check(recovered.status==='queued' && posts===1,'Recovery sent a duplicate')
  results.push('lost send response recovers persisted request without sending again')
  stored={id:'uncertain-message',status:'uncertain'};requestKey=null
  for(let i=0;i<2;i++) {
    try {await queueChatMessage('fixture-customer','Other text','fixture-org');throw new Error('Expected uncertain')} catch(e) {check(e.message.includes('uncertain'),'Uncertain outcome not surfaced')}
  }
  check(posts===1,'Uncertain request retried')
  results.push('uncertain outcome retains send reference and blocks resend')
  const original=Storage.prototype.setItem
  Storage.prototype.setItem=function(){throw new DOMException('Quota','QuotaExceededError')}
  try {await queueChatMessage('fixture-customer','Blocked','fixture-org');throw new Error('Expected storage failure')} catch(e) {check(e.message.includes('No message was requested'),'Storage failure not fail-closed')}
  finally {Storage.prototype.setItem=original}
  results.push('unavailable browser storage prevents an untracked send')

  const host=document.body.appendChild(document.createElement('div')),root=createRoot(host)
  let historyCalls=0,failHistory=false
  const button=text=>[...host.querySelectorAll('button')].find(b=>(b.textContent.includes(text)||b.getAttribute('aria-label')===text))
  const click=async text=>{check(button(text),`Missing ${text}`);flushSync(()=>button(text).click());await settle()}
  const customers=[{id:'one',firstName:'FixtureOne',lastName:'Customer',phone:'7025551234',purchases:[]},
    {id:'two',firstName:'FixtureTwo',lastName:'Customer',phone:'7025555678',purchases:[]}]
  try {
    const render = (canSend=true) => flushSync(()=>root.render(<CRMPanel customers={customers} serverOnline messagingAvailability={{canSend,message:canSend ? '' : 'Sending disabled by backend'}} onClose={()=>{}}
      onSendSMS={async()=>({id:'fixture',queued:true,status:'queued',body:'Hello'})}
      onGetSMSHistory={async customer=>{historyCalls++;if(failHistory)throw new Error('Offline');return [{id:customer.id,body:`Reply for ${customer.id}`,direction:'inbound',status:'received',createdAt:new Date().toISOString()}]}} />))
    render()
    const select=async name=>{
      const label=[...host.querySelectorAll('span,p')].find(n=>n.textContent===`${name} Customer`)
      check(label,`Missing customer ${name}`);flushSync(()=>label.click());await settle()
    }
    await select('FixtureOne');await click('Chat / SMS')
    check(host.textContent.includes('Reply for one'),'Inbound missing')
    const callsBeforeFocus=historyCalls
    document.dispatchEvent(new Event('visibilitychange'));await settle()
    check(historyCalls>callsBeforeFocus,'Conversation did not refresh on return')
    const textarea=host.querySelector('textarea')
    check(textarea,'Missing composer')
    flushSync(()=>{
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(textarea,'Hello')
      textarea.dispatchEvent(new Event('input',{bubbles:true}))
    })
    render(false);await settle()
    check(button('Send SMS')?.disabled,'Blocked sending looks enabled')
    check(getComputedStyle(button('Send SMS')).cursor==='not-allowed','Blocked sending has active cursor')
    check(host.textContent.includes('Sending disabled by backend'),'Missing blocked reason')
    render(true);await settle()
    await click('Send SMS')
    check(host.textContent.includes('Queued'),'Queue acceptance incorrectly labeled delivered')
    failHistory=true;await click('Refresh messages')
    check(host.textContent.includes('Unable to refresh messages'),'Read error hidden as empty history')
    check(host.textContent.includes('Reply for one'),'Refresh failure discarded loaded conversation')
    failHistory=false;await select('FixtureTwo');await click('Chat / SMS')
    check(!host.textContent.includes('Reply for one') && host.textContent.includes('Reply for two'),'History leaked across customers')
    check(historyCalls>=3,'History refresh not called')
    results.push('CRM renders inbound, labels queued accurately, refreshes history and isolates selected customer')
  } finally {root.unmount();host.remove()}
  return results
}

export async function runLayout() {
 const host=document.body.appendChild(document.createElement('div')),root=createRoot(host)
 host.style.height='600px';host.style.width='100%'
 const customer={id:'layout',firstName:'Layout',phone:'7025551234',smsConsentStatus:'opted_in'}
 let latest=Array.from({length:50},(_,i)=>({id:String(i).padStart(3,'0'),body:'Message '+i+'\nSecond line',direction:i%2?'outbound':'inbound',status:i%2?'delivered':'received',createdAt:new Date(2026,10,1,0,i).toISOString()}))
 let oldCalls=0,sends=0
 const history=async(c,options)=>{if(options?.before){oldCalls++;return [{...latest[0],id:'older',body:'Older message',createdAt:'2026-10-01T00:00:00Z'},latest[0]]}return latest}
 const send=async()=>{sends++;return {id:'sent',status:'queued',body:'Test'}}
 const render=(tokens,consent='opted_in')=>flushSync(()=>root.render(<div style={{...tokens,height:'100%'}}><CRMConversation customer={{...customer,smsConsentStatus:consent}} onGetSMSHistory={history} onSendSMS={send} messagingNotice="Test number only"/></div>))
 const click=async label=>{const b=[...host.querySelectorAll('button')].find(b=>b.textContent.includes(label)||b.getAttribute('aria-label')===label);check(b,'Missing '+label);flushSync(()=>b.click());await settle()}
 try{
  render(DARK);await settle()
  const viewport=host.querySelector('.crm-history')
  check(viewport.scrollHeight-viewport.scrollTop-viewport.clientHeight<5,'Opening did not scroll to newest')
  viewport.scrollTop=100;viewport.dispatchEvent(new Event('scroll'))
  const before=viewport.scrollTop
  latest=[...latest,{id:'new',body:'New incoming',direction:'inbound',status:'received',createdAt:'2026-11-02T00:00:00Z'}]
  await click('Refresh messages')
  check(viewport.scrollTop===before,'Incoming message interrupted reading')
  check(host.textContent.includes('New messages'),'Missing new-message indicator')
  await click('Load older messages')
  check(oldCalls===1&&host.querySelectorAll('.crm-bubble').length===52,'Pagination lost or duplicated rows')
  check(viewport.scrollTop>before,'Older page did not preserve scroll anchor')
  await click('New messages')
  check(viewport.scrollHeight-viewport.scrollTop-viewport.clientHeight<5,'Scroll to bottom failed')
  check(getComputedStyle(host.querySelector('.crm-bubble')).whiteSpace==='pre-wrap','Line breaks lost')
  const dark=getComputedStyle(host.querySelector('.crm-conversation')).backgroundColor
  render(LIGHT);await settle()
  check(getComputedStyle(host.querySelector('.crm-conversation')).backgroundColor!==dark,'Light theme not applied')
  check(host.querySelector('.crm-conversation').getBoundingClientRect().width<=innerWidth,'Conversation overflows viewport')
  const input=host.querySelector('textarea')
  flushSync(()=>{Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'Test');input.dispatchEvent(new Event('input',{bubbles:true}))})
  render(LIGHT,'opted_out');await settle()
  check(host.querySelector('[aria-label="Send SMS"]').disabled,'Opt-out did not block sending')
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await settle()
  check(sends===0,'Opt-out bypassed by Enter')
  render(LIGHT);await settle()
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true}));await settle()
  check(sends===0,'Shift Enter sent message')
  input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));await settle()
  check(sends===1,'Double Enter duplicated send')
  check(host.textContent.includes('Test number only'),'Test restriction hidden')
  const originalFetch=window.fetch
  setOrgIdCache('11111111-1111-4111-8111-111111111111')
  window.fetch=async()=>({ok:true,json:async()=>[{id:'activity',customer_id:'customer-supabase',body:'Latest preview',created_at:'2026-11-24T12:00:00Z',direction:'inbound',status:'received'}]})
  try{
    localStorage.setItem('fluxe-client-config-v1',JSON.stringify({supabaseUrl:'https://fixture.invalid',supabaseAnonKey:'public',machineEmail:'machine@fixture.invalid'}))
    window.fetch=async()=>({ok:true,json:async()=>({access_token:'layout-admin',expires_in:3600,user:{app_metadata:{backend_role:'admin',crm_admin:true}}})})
    await signInCRMAdmin('admin@fixture.invalid','fixture-only')
    window.receiptBackend=inboxBackend({...customer,supabaseId:'customer-supabase'},history)
    flushSync(()=>root.render(<div style={{...LIGHT,height:'100%',display:'flex'}}><CRMInbox customers={[{...customer,supabaseId:'customer-supabase'}]} onGetSMSHistory={history} onSendSMS={send} onProfile={()=>{}}/></div>))
    await settle()
    check(host.textContent.includes('Latest preview'),'Inbox missing activity preview')
    await click('Latest preview')
    check(host.querySelector('.crm-conversation'),'Inbox did not open conversation')
    if(innerWidth<700)check(getComputedStyle(host.querySelector('.crm-conversations')).display==='none','Mobile list did not collapse')
    await click('Conversations')
    check(!host.querySelector('.crm-conversation'),'Back did not close conversation')
    await click('New conversation')
    check(host.textContent.includes('Layout'),'New conversation missing existing customer')
  }finally{window.fetch=originalFetch}
  return 'Inbox navigation, pagination, scroll, themes, consent and keyboard sending at '+innerWidth+'px'
 }finally{root.unmount();host.remove()}
}

let previewCleanup
export async function runBackendInbox() {
 const originalFetch=window.fetch,originalBackend=window.receiptBackend
 localStorage.setItem('fluxe-client-config-v1',JSON.stringify({supabaseUrl:'https://fixture.invalid',supabaseAnonKey:'public',machineEmail:'machine@fixture.invalid'}))
 window.fetch=async()=>({ok:true,json:async()=>({access_token:'inbox-admin',expires_in:3600,user:{app_metadata:{backend_role:'admin',crm_admin:true}}})})
 await signInCRMAdmin('admin@fixture.invalid','fixture-only')
 const host=document.body.appendChild(document.createElement('div')),root=createRoot(host)
 host.style.height='600px'
 const other='22222222-2222-4222-8222-222222222222',event='33333333-3333-4333-8333-333333333333'
 const stamp='2026-12-04T01:02:03.123456+00:00',calls=[]
 const conv=(id,name,linked)=>({id,created_at:stamp,channel:'sms',remote_phone:'+17025551234',local_phone:'+17025550000',latest_message:{customer_id:linked,body:name,created_at:stamp}})
 const entry=(id,body)=>({id,occurred_at:stamp,message:{id:'message-'+id,created_at:stamp,body,direction:'inbound',status:'received'}})
 let fail=false
 window.receiptBackend=async path=>{
  calls.push(path);const u=new URL(path,'https://fixture.invalid'),older=u.searchParams.has('beforeId')
  if(fail)return {ok:false,status:503}
  return {ok:true,json:async()=>path.includes('/messages?')?
   {items:[entry(older?other:event,older?'Older backend message':'Current backend message')],nextCursor:older?null:{beforeId:event,beforeAt:stamp}}:
   {items:[conv(older?other:conversationId,older?'Unknown preview':'Known preview',older?null:'known')],nextCursor:older?null:{beforeId:conversationId,beforeAt:stamp}}}
 }
 const click=async text=>{
  const b=[...host.querySelectorAll('button')].find(b=>b.textContent.includes(text)||b.getAttribute('aria-label')===text)
  check(b,'Missing '+text);flushSync(()=>b.click());await settle()
 }
 try {
  flushSync(()=>root.render(<div style={{...LIGHT,height:'100%',display:'flex'}}><CRMInbox customers={[{id:'known',supabaseId:'known',firstName:'Known',phone:'7025551234',smsConsentStatus:'opted_in'}]} onProfile={()=>{}} onSendSMS={async()=>{throw Error('No test send allowed')}}/></div>))
  await settle();await click('Known preview');check(host.textContent.includes('Current backend message'),'Backend history missing')
  await click('Load older messages');check(host.querySelectorAll('.crm-bubble').length===2,'Older history did not merge')
  const historyCall=calls.find(p=>p.includes('/messages?')&&p.includes('beforeId='))
  check(new URL(historyCall,'https://fixture.invalid').searchParams.get('beforeId')===event,'Used message ID instead of event cursor')
  check(new URL(historyCall,'https://fixture.invalid').searchParams.get('beforeAt')===stamp,'Cursor precision lost')
  fail=true;await click('Refresh messages');check(host.textContent.includes('Older backend message'),'Failure erased loaded history')
  check(host.textContent.includes('unavailable'),'Backend error hidden');fail=false
  await click('Conversations');await click('Load older conversations');await click('Unknown preview')
  check(host.textContent.includes('Unknown customer'),'Unknown sender omitted')
  check(!host.querySelector('[aria-label="View customer profile"]'),'Unknown linked to profile')
  check(host.querySelector('[aria-label="Send SMS"]').disabled,'Unknown sender can send')
  clearCRMAdminSession();document.dispatchEvent(new Event('visibilitychange'));await settle()
  check(!host.querySelector('.crm-bubble')&&host.textContent.includes('Messaging access'),'Logout retained conversation cache')
  return 'Backend Inbox: list/history cursors, unknown sender, error retention and logout cache clearing'
 } finally {root.unmount();host.remove();window.fetch=originalFetch;window.receiptBackend=originalBackend;clearCRMAdminSession()}
}

export async function previewCRM(mode,section) {
 previewCleanup?.()
 localStorage.setItem('fluxe-theme-v1',mode)
 localStorage.setItem('fluxe-client-config-v1',JSON.stringify({supabaseUrl:'https://fixture.invalid',supabaseAnonKey:'public',machineEmail:'machine@fixture.invalid'}))
 const originalFetch=window.fetch
 const customer={id:'preview',supabaseId:'preview-db',firstName:'Sophia',lastName:'Martinez',phone:'(702) 555-0148',smsConsentStatus:'opted_in',purchases:[],fragrancePreferences:['Floral'],notes:'Interested in fresh fragrances.'}
 window.fetch=async url=>({ok:true,json:async()=>url.includes('/auth/')?{access_token:'fixture-admin',expires_in:3600,user:{app_metadata:{backend_role:'admin',crm_admin:true}}}:url.includes('/api/crm/config')?{enabled:true,sendingEnabled:true}:[{id:'activity',customer_id:'preview-db',body:'Thank you! I will stop by this afternoon.',created_at:new Date().toISOString(),direction:'inbound',status:'received'}]})
 const host=document.body.appendChild(document.createElement('div')),root=createRoot(host)
 let closed=false
 const history=async()=>[
  {id:'a',body:'Hi! Do you have any fresh fragrances for a gift?',direction:'inbound',status:'received',createdAt:new Date(Date.now()-3600000).toISOString()},
  {id:'b',body:'Hello Sophia! Yes, we have a few options you might like. We can help you choose when you visit.',direction:'outbound',status:'delivered',createdAt:new Date(Date.now()-3500000).toISOString()},
  {id:'c',body:'Thank you! I will stop by this afternoon.',direction:'inbound',status:'received',createdAt:new Date(Date.now()-3400000).toISOString()}]
 window.receiptBackend=inboxBackend(customer,history)
 flushSync(()=>root.render(<ThemeProvider><CRMPanel customers={[customer]} serverOnline messagingAvailability={{canSend:true,message:'SMS sending is restricted to the configured test number.'}} onClose={()=>{closed=true;root.unmount()}} onGetSMSHistory={history} onSendSMS={async()=>{throw Error('Real sends disabled in visual fixture')}}/></ThemeProvider>))
 await settle()
 const click=async label=>{const b=[...host.querySelectorAll('button')].find(b=>b.textContent===label);check(b,'Missing '+label);flushSync(()=>b.click());await settle()}
 await click('Messaging access')
 check(host.querySelector('dialog').open,'Auth dialog did not open')
 await signInCRMAdmin('admin@fixture.invalid','fixture-only')
 host.querySelector('dialog').close()
 await new Promise(r=>setTimeout(r,1100))
 check(host.textContent.includes('Admin session'),'Missing authenticated indicator')
 const token=getCRMAdminToken()
 await click('Messages');check(getCRMAdminToken()===token,'Section change terminated session')
 await click('Customers');check(getCRMAdminToken()===token,'Return terminated session')
 const name=[...host.querySelectorAll('p,span')].find(n=>n.textContent==='Sophia Martinez')
 flushSync(()=>name.click());await settle()
 const workspace=host.querySelector('.crm-customer-workspace')
 const detail=workspace.lastElementChild
 check(Math.abs(detail.getBoundingClientRect().right-workspace.getBoundingClientRect().right)<3,'Unused space after customer detail')
 check(getComputedStyle(detail).backgroundColor===(mode==='dark'?'rgb(13, 21, 38)':'rgb(255, 255, 255)'),'Customer detail theme mismatch')
 if(section==='messages'){
  await click('Messages')
  const item=host.querySelector('.crm-conversation-item');check(item,'Conversation missing');flushSync(()=>item.click());await settle()
 }
 check(host.querySelectorAll('.crm-admin-access').length===1,'Duplicate auth component')
 check(host.querySelectorAll('.crm-unified-header').length===1,'Duplicate header')
 check(host.querySelector('.crm-workspace').scrollWidth<=innerWidth,'CRM horizontal overflow')
 previewCleanup=()=>{root.unmount();host.remove();window.fetch=originalFetch;localStorage.removeItem('fluxe-client-config-v1')}
 window.finishCRMPreview=async()=>{
  await click('Sign out of messaging');check(!getCRMAdminToken(),'Sign out retained token')
  await signInCRMAdmin('admin@fixture.invalid','fixture-only')
  await click('Back to POS');check(closed&&!getCRMAdminToken(),'Closing CRM did not end session')
  host.remove();window.fetch=originalFetch;localStorage.removeItem('fluxe-client-config-v1');previewCleanup=null
  return true
 }
 return mode+' '+section+' theme, width, dialog and session navigation verified'
}
