import React from 'react'
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'
import {queueChatMessage} from '../src/services/crmMessaging'
import CRMPanel from '../src/components/CRMPanel'
const check=(v,m)=>{if(!v)throw new Error(m)}
const settle=()=>new Promise(r=>setTimeout(r,30))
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
  const button=text=>[...host.querySelectorAll('button')].find(b=>b.textContent.includes(text))
  const click=async text=>{check(button(text),`Missing ${text}`);flushSync(()=>button(text).click());await settle()}
  const customers=[{id:'one',firstName:'FixtureOne',lastName:'Customer',phone:'7025551234',purchases:[]},
    {id:'two',firstName:'FixtureTwo',lastName:'Customer',phone:'7025555678',purchases:[]}]
  try {
    flushSync(()=>root.render(<CRMPanel customers={customers} serverOnline onClose={()=>{}}
      onSendSMS={async()=>({id:'fixture',queued:true,status:'queued',body:'Hello'})}
      onGetSMSHistory={async customer=>{historyCalls++;if(failHistory)throw new Error('Offline');return [{id:customer.id,body:`Reply for ${customer.id}`,direction:'inbound',status:'received',createdAt:new Date().toISOString()}]}} />))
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
    await click('Send SMS')
    check(host.textContent.includes('Message recorded — queued'),'Queue acceptance incorrectly labeled sent')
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
