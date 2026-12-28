// The committed updater (createMacStrategy: mac-client.ts, mac.ts, mac-bundle-swap.ts) runs inside the untouched, signed,
// public Hermes app with its real electron-updater, Squirrel, ShipIt and feed. Only backend teardown is a stand-in: it
// signals the backend PIDs that run from the app's own bundle.
// unload:      remove the ShipIt job 1.1 s after the quit, as loginwindow does in #169598.
// tamper:      damage the staged copy after Squirrel accepted it; the update must fail with the app untouched. Then retry.
// interrupted: 1.1.0's own update, ShipIt stopped right after its move; then an update with the committed code.
// slowbase / slowhead: CPU load during verification, main's updater vs the committed one.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const leg = process.argv[2]
const APP = '/Applications/Hermes Agent.app'
const LABEL = 'com.nousresearch.hermes-bundled.ShipIt'
const JOB = `gui/${os.userInfo().uid}/${LABEL}`
const CACHES = path.join(os.homedir(), 'Library/Caches', LABEL)
const EVENTS = '/tmp/events.jsonl'
const start = Date.now()
const say = (...a) => console.log(`[${((Date.now() - start) / 1000).toFixed(1)}]`, ...a)
const sleep = s => new Promise(r => setTimeout(r, s * 1000))
const sh = (f, ...a) => { const r = spawnSync(f, a, { encoding: 'utf8' }); return { rc: r.status, out: (r.stdout + r.stderr).trim() } }
const version = () => sh('/usr/libexec/PlistBuddy', '-c', 'Print CFBundleShortVersionString', `${APP}/Contents/Info.plist`).out
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const pids = p => sh('/usr/bin/pgrep', '-f', p).out.split('\n').filter(Boolean).map(Number)
const stopBackends = () => { for (const pid of pids(`${APP}/Contents/Resources/agent-payload/`)) { try { process.kill(pid, 'SIGTERM') } catch {} } }
const note = key => sh('/usr/bin/defaults', '-currentHost', 'read', LABEL, key).rc === 0
const signed = () => sh('/usr/bin/codesign', '--verify', '--deep', '--strict', APP).rc === 0
const jobUp = () => sh('/bin/launchctl', 'print', JOB).rc === 0
const events = () => fs.existsSync(EVENTS) ? fs.readFileSync(EVENTS, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
const stagedDirs = () => fs.existsSync(CACHES) ? fs.readdirSync(CACHES).filter(n => n.startsWith('update.')) : []
const until = async (f, s, what) => { const t = Date.now(); while (Date.now() - t < s * 1000) { const v = await f(); if (v) return v; await sleep(0.2) } throw new Error('timeout: ' + what) }

async function attach() {
  const target = await until(async () => { try { return (await (await fetch('http://127.0.0.1:9229/json')).json())[0] } catch { return null } }, 120, 'inspector')
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
  let seq = 0; const waiting = new Map(); ws.onmessage = m => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); waiting.delete(d.id) }
  const run = async body => { const id = ++seq; const reply = new Promise(r => waiting.set(id, r))
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { awaitPromise: true, returnByValue: true, expression: `(async () => { const require = process.getBuiltinModule('module').createRequire('/x.js'); ${body} })()` } }))
    const { result, error } = await reply; if (error || result.exceptionDetails) throw new Error(JSON.stringify(error ?? result.exceptionDetails).slice(0, 900)); return result.result.value }
  return { run, close: () => ws.close() }
}
const open = () => sh('/usr/bin/open', '-n', '-a', APP, '--args', '--inspect=127.0.0.1:9229')
async function launch() {
  open(); const c = await attach(); const pid = await c.run('return process.pid')
  await c.run(`const { BrowserWindow } = require('electron'); for (let i = 0; i < 90; i++) { for (const w of BrowserWindow.getAllWindows()) { try { if (await w.webContents.executeJavaScript('Boolean(window.hermesDesktop?.updates)')) return } catch {} } await new Promise(r => setTimeout(r, 1000)) } throw new Error('no window')`)
  await sleep(8); return { ...c, pid }
}
/** Our strategy must be the only user of Electron's single autoUpdater. */
async function disablePrestage() {
  open(); const c = await attach(); const pid = await c.run('return process.pid')
  await c.run(`const p = require('path').join(require('electron').app.getPath('userData'), 'updates.json'); const fs = require('fs'); let o = {}; try { o = JSON.parse(fs.readFileSync(p)) } catch {} fs.writeFileSync(p, JSON.stringify({ ...o, backgroundPrestage: false }))`)
  c.close(); process.kill(pid, 'SIGKILL'); stopBackends(); await sleep(3)
}
const bundle = leg === 'slowbase' ? 'updater-base.cjs' : 'updater-head.cjs'
async function apply(c, pinned) {
  await c.run(`const fs = require('fs'), path = require('path'), cp = require('child_process'); const { app, autoUpdater } = require('electron'); const APP = ${JSON.stringify(APP)}
    const ev = (what, more) => fs.appendFileSync(${JSON.stringify(EVENTS)}, JSON.stringify({ at: Date.now(), what, installed: cp.spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleShortVersionString', APP + '/Contents/Info.plist'], { encoding: 'utf8' }).stdout.trim(), ...more }) + '\\n')
    if (!globalThis.__s) { const res = process.resourcesPath, base = 'https://hermes-assets.nousresearch.com'
      autoUpdater.on('before-quit-for-update', () => ev('quit'))
      globalThis.__s = require(${JSON.stringify(path.resolve(bundle))}).createMacStrategy({ channel: 'stable', light: false, feedBaseUrl: base,
        ${pinned ? "feed: { url: base + '/releases/channel-builds/ed5c983cdb22996c5c70f364846ba389/darwin/stable-mac.yml', channel: 'stable' }, expectedVersion: '1.1.1'," : ''}
        hermesHome: path.join(require('os').homedir(), '.hermes'), resourcesPath: res, installStamp: JSON.parse(fs.readFileSync(path.join(res, 'install-stamp.json'))), appVersion: app.getVersion(),
        log: m => ev('log', { m }), emitProgress: p => { if (p.stage !== 'fetch') ev(p.stage, { m: p.message }) },
        beforeInstall: async () => { ev('teardown'); const own = cp.spawnSync('/usr/bin/pgrep', ['-f', APP + '/Contents/Resources/agent-payload/'], { encoding: 'utf8' }).stdout.split('\\n').filter(Boolean)
          for (const pid of own) { try { process.kill(Number(pid), 'SIGTERM') } catch {} } }, onInstallFailure: async () => ev('restore') }) }
    ev('apply'); __s.apply().then(r => ev('returned', { r }), e => ev('failed', { m: String(e) }))`)
  c.close()
}
const finish = async pid => {
  await until(() => !alive(pid), 900, 'app quit'); say('app exited')
  await sleep(1.1); say('unload rc', sh('/bin/launchctl', 'bootout', JOB).rc)
  const again = await until(() => pids(`${APP}/Contents/MacOS/Hermes`).filter(p => p !== pid)[0], 60, 'relaunch').catch(() => null)
  await sleep(15)
  return { relaunched: Boolean(again && alive(again)), shipItRunning: pids('Squirrel.framework/Resources/ShipIt').length }
}
const out = {}
fs.rmSync(EVENTS, { force: true })
if (leg === 'interrupted') {
  const c = await launch()
  await c.run(`const { BrowserWindow } = require('electron'); BrowserWindow.getAllWindows()[0].webContents.executeJavaScript('window.hermesDesktop.updates.apply()').catch(() => {})`); c.close()
  await until(() => !alive(c.pid), 600, 'first quit'); say('1.1.0 quit for its own update')
  await until(() => version() === '1.1.1', 300, 'ShipIt move'); sh('/bin/launchctl', 'bootout', JOB); await sleep(1)
  out.afterInterruption = { installed: version(), restoreNote: note('SQRLInstallerOwnedBundle'), shipIt: pids('Resources/ShipIt').length }; say(JSON.stringify(out))
  stopBackends()
}
await disablePrestage()
const c = await launch(); say('pid', c.pid, 'installed', version())
await apply(c, leg === 'interrupted')
// Does the installed app ever go missing?
fs.writeFileSync('/tmp/watch.mjs', `import fs from 'node:fs'; const p = ${JSON.stringify(APP + '/Contents/Info.plist')}, e = ${JSON.stringify(EVENTS)}; let n = 0, missing = 0
  while (!(fs.existsSync(e) && fs.readFileSync(e, 'utf8').includes('"teardown"'))) await new Promise(r => setTimeout(r, 5))
  const end = Date.now() + 12000; while (Date.now() < end) { n++; try { fs.statSync(p) } catch { missing++ } }
  fs.writeFileSync('/tmp/watch.json', JSON.stringify({ checks: n, missing }))`)
if (leg === 'unload' || leg === 'interrupted') spawn(process.execPath, ['/tmp/watch.mjs'], { stdio: 'inherit' })
if (leg.startsWith('slow')) {
  await until(() => events().some(e => e.m === 'Verifying the signed macOS update.'), 400, 'verification'); say('load on')
  const load = Array.from({ length: 6 }, () => spawn('/usr/bin/yes', [], { stdio: 'ignore' }))
  await until(() => events().some(e => ['failed', 'teardown'].includes(e.what)), 800, 'verdict').finally(() => load.forEach(p => p.kill())); say('load off')
}
if (leg === 'tamper') {
  await until(jobUp, 600, 'staged')
  const staged = decodeURIComponent(new URL(JSON.parse(fs.readFileSync(path.join(CACHES, 'ShipItState.plist'), 'utf8')).updateBundleURL).pathname)
  fs.appendFileSync(path.join(staged, 'Contents/Info.plist'), ' '); say('tampered')
  await until(() => events().some(e => ['failed', 'quit'].includes(e.what)), 400, 'verdict'); await sleep(1)
  out.refused = { events: events().map(e => e.what + (e.m ? ': ' + e.m : '')), installed: version(), signatureOk: signed(), appStillOpen: alive(c.pid), staged: stagedDirs() }; say(JSON.stringify(out.refused))
  fs.rmSync(EVENTS); await apply(await attach(), false); say('retry')
}
if (leg === 'slowbase') out.stillOpen = alive(c.pid); else Object.assign(out, await finish(c.pid))
const es = events(), at = es[0]?.at
console.log('EVENTS\n' + es.map(e => `+${((e.at - at) / 1000).toFixed(1)} ${e.what} installed=${e.installed} ${e.m ?? ''}`).join('\n'))
const log = path.join(CACHES, 'ShipIt_stderr.log')
console.log('SHIPIT\n' + (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(l => /ShipIt\[\d+/.test(l)).join('\n') : ''))
console.log('RESULT ' + JSON.stringify({ leg, installed: version(), signatureOk: signed(), gatekeeper: sh('/usr/sbin/spctl', '-a', '-vv', '-t', 'exec', APP).out.split('\n').slice(0, 2).join(' '), restoreNote: note('SQRLInstallerOwnedBundle'), cache: stagedDirs(), watch: fs.existsSync('/tmp/watch.json') ? JSON.parse(fs.readFileSync('/tmp/watch.json', 'utf8')) : null, ...out }))
process.exit(0)
