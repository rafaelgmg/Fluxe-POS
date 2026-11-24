const {test}=require('node:test')
const assert=require('node:assert/strict')
const {canChat}=require('./crmChat')
test('chat requires both trusted administrator role and explicit enrollment',()=>{
 for(const auth of [null,{}, {role:'admin'}, {role:'crm_agent',crmAdmin:true}, {role:'machine',crmMessaging:true}, {role:'admin',crmMessaging:true}]) assert.ok(!canChat(auth))
 assert.equal(canChat({role:'admin',crmAdmin:true}),true)
})
