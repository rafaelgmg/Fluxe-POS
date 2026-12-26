// Uses an installed Chromium browser and a disposable profile; no production access.
import { createServer } from 'node:http'
import { readFile, mkdtemp, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const bundle = await build({ entryPoints: ['tests/crmChat.integration.jsx'], bundle: true,
  plugins: [{ name: 'mock-backend', setup(builder) {
    builder.onLoad({filter:/crmMessaging\.css$/}, async args=>({contents:`const style=document.createElement('style');style.textContent=${JSON.stringify(await readFile(args.path,'utf8'))};document.head.appendChild(style)`,loader:'js'}))
    builder.onResolve({ filter: /backendApi$/ }, () => ({ path: 'backend', namespace: 'mock' }))
    builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: 'export const backendFetch = (...args) => window.receiptBackend(...args)' }))
  } }],
  write: false, format: 'esm', jsx: 'automatic', define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"development"' },
})

const browser = process.env.TEST_BROWSER || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const profile = await mkdtemp(join(tmpdir(), 'fluxe-crm-browser-'))
const server = createServer(async (req, res) => {
  if (req.url === '/hook-test.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.outputFiles[0].text); return }
  res.end('<html><body>CRM chat test</body></html>')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: 'ignore' })
let socket
try {
  let port
  for (let i = 0; i < 100; i++) {
    try { port = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]; break } catch { await delay(100) }
  }
  if (!port) throw new Error('Browser did not start')
  const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
  socket = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl)
  await new Promise(resolve => socket.addEventListener('open', resolve, { once: true }))
  let id = 0
  const pending = new Map()
  socket.addEventListener('message', event => {
    const msg = JSON.parse(event.data)
    if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
  })
  const call = (method, params = {}) => new Promise(resolve => {
    const requestId = ++id
    pending.set(requestId, resolve)
    socket.send(JSON.stringify({ id: requestId, method, params }))
  })
  await call('Page.navigate', { url: origin })
  await delay(500)
  const response = await Promise.race([
    call('Runtime.evaluate', { expression: "import('/hook-test.js').then(m => m.run())", awaitPromise: true, returnByValue: true }),
    delay(30000, null, { ref: false }).then(() => { throw new Error('CRM chat tests timed out') }),
  ])
  if (response.error || response.result?.exceptionDetails) throw new Error(JSON.stringify(response))
  const results = response.result.result.value
  for (const result of results) console.log(`PASS: ${result}`)
  const backend=await call('Runtime.evaluate',{expression:"import('/hook-test.js').then(m=>m.runBackendInbox())",awaitPromise:true,returnByValue:true})
  if(backend.error||backend.result?.exceptionDetails)throw new Error(JSON.stringify(backend))
  console.log('PASS: '+backend.result.result.value)
  for (const width of [1280,390]) {
    await call('Emulation.setDeviceMetricsOverride',{width,height:850,deviceScaleFactor:1,mobile:false})
    for(const mode of ['dark','light']) {
      const activity=await call('Runtime.evaluate',{expression:`import('/hook-test.js').then(m=>m.runActivity('${mode}'))`,awaitPromise:true,returnByValue:true})
      if(activity.error||activity.result?.exceptionDetails)throw new Error(JSON.stringify(activity))
      console.log(`PASS: ${mode} ${width}px: `+activity.result.result.value)
    }
    const layout=await call('Runtime.evaluate',{expression:"import('/hook-test.js').then(m=>m.runLayout())",awaitPromise:true,returnByValue:true})
    if(layout.error||layout.result?.exceptionDetails)throw new Error(JSON.stringify(layout))
    console.log('PASS: '+layout.result.result.value)
  }
  await call('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false})
  await mkdir('artifacts/crm-visual',{recursive:true})
  for (const mode of ['dark','light']) for (const section of ['customers','messages']) {
    const preview=await call('Runtime.evaluate',{expression:`import('/hook-test.js').then(m=>m.previewCRM('${mode}','${section}'))`,awaitPromise:true,returnByValue:true})
    if(preview.error||preview.result?.exceptionDetails)throw new Error(JSON.stringify(preview))
    const shot=await call('Page.captureScreenshot',{format:'png'})
    await writeFile(`artifacts/crm-visual/${section}-${mode}.png`,Buffer.from(shot.result.data,'base64'))
    const finish=await call('Runtime.evaluate',{expression:'window.finishCRMPreview()',awaitPromise:true,returnByValue:true})
    if(finish.error||finish.result?.exceptionDetails)throw new Error(JSON.stringify(finish))
    console.log('PASS: '+preview.result.result.value+'; sign out and CRM close verified')
  }
  console.log(`${results.length+7} real-browser checks plus four previews passed. Disposable profile: ${profile}`)
} finally {
  socket?.close()
  child.kill()
  server.close()
}
