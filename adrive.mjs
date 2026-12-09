#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { connect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const localDex = join(here, 'helper/build/classes.dex')
const remoteDex = '/data/local/tmp/adrive.dex'
const helperRun = `ANDROID_DATA=/data/local/tmp CLASSPATH=${remoteDex} app_process /system/bin Dump`
const helperSocket = 'localabstract:adrive'
// Matches PROTOCOL in helper/Dump.java.
const PROTOCOL = 4

const USAGE = `adrive: drive any Android app (release builds too) over adb. Device: ANDROID_SERIAL.

  ui [--all] [--windows] [--json] [--wait <query>]  visible elements: class text= desc= id= flags @centerX,centerY [bounds]
  look [--windows] [--wait <query>]  actionable elements with refs: [3] Button "Play"; act on them as @3
  tap <query|x,y|@ref> [--nth N]  tap the element matching text/desc/id (exact first, then substring)
  longpress <query|x,y|@ref>
  slide <query|@ref> <0..1>      drag a slider to a fraction of its width
  drag <from> <to> [--hold ms] [--ms ms]  press, hold (default 600 ms, for drag and drop), then move (default 500 ms);
                             from and to are each a query, x,y or @ref
  pinch <query|x,y|@ref> in|out [--ms ms]  two fingers on the element: out spreads them (zoom in), in closes them
  type <text>                set the focused field's text (any Unicode, newlines too) and check it;
                             --append adds, --keys types ASCII key events (options before --)
  swipe <x1> <y1> <x2> <y2> [ms]
  scroll up|down|left|right
  key back|home|enter|del|tab|<KEYCODE>
  wait <query> [seconds]     wait until an element appears (default 10 s)
  gone <query> [seconds]     wait until it disappears
  shot [file.png]            screenshot (default adrive.png in the temp folder)
  launch <package>
  stop <package>
  current                    foreground package/activity

  --package defaults to the foreground app.
  Element commands accept --windows; tap/longpress/slide/pinch accept --nth N.
  ui and look --wait <query> first wait up to 10 s for an element only the new screen has (matching
  falls back to substring, so 'Ready' also matches 'Not ready'); on a timeout they still list the screen.
  tap, longpress, slide, drag, pinch, type, swipe, scroll and key wait up to 2 s for the screen to settle and print what
  changed (left, appeared:, gone:, changed:); --quiet skips that, --json prints it as data. type takes them before --.
  Use -- before literal arguments that begin with --.
  log [regex] [--package pkg] [--lines N]  recent logcat lines from the app's process (default 200)
  log-clear                      clear logcat, to read only what happens next
  crash [--package pkg]                    last crash / ANR stack traces
  perf [--package pkg] [--reset]           CPU by thread, memory, frame jank since last --reset
  audio [seconds] [--package pkg] [--json] the app's audio tracks: which are audible, underruns, buffers, output thread;
                                 with seconds, the underrun frames and dropouts each track gained in that time
  media [--package pkg] [--json]           the app's media session: state, position in ms, speed
  run <steps.json|-> [--package pkg] [--trace out.perfetto-trace] [--json]
      [--repeat N] [--save base.json] [--baseline base.json] [--update-snapshots]
                                 run steps like [["tap","Play"],{"do":["wait","Ready"],"settle":1}]; frames, CPU, PSS per step.
                                 --repeat runs them N times (start with a launch step); --save keeps the samples;
                                 --baseline compares p90, janky, CPU and PSS per step and exits 1 on a regression.
                                 {"do":["snap","home"],"mask":["@3","0,0,1080,200"],"threshold":0.001} compares the screen
                                 with snapshots/home.png next to the steps file; --update-snapshots writes it
  open <url>                     open a deep link
  reload [--package pkg] [--port N]  reload a React Native debug app's JS through Metro (default port 8081),
                                 else through its dev menu; waits for the JS to restart
  clear <pkg>                    wipe app data (signs out)
  daemon status|stop             the helper stays up 30 s after a command; stop frees the device for other tools
  mcp                            run as an MCP server over stdio
  skill install                  install the Claude Code skill to ~/.claude/skills/adrive
  version                        print the adrive version

  ADRIVE_NO_DAEMON=1 runs the helper once per command. ADRIVE_DAEMON_IDLE=<seconds> changes the 30 s.`

const adb = (args, opts = {}) =>
  execFileSync('adb', args, { encoding: opts.binary ? 'buffer' : 'utf8', timeout: opts.timeout ?? 15000, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] })
const sh = (cmd) => adb(['shell', cmd])
const quote = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'"
const shell = (...args) => sh(args.map(quote).join(' '))

function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`)
  return value
}
function number(value, name, min = 0, integer = true) {
  if (value === undefined || String(value).trim() === '' || !Number.isFinite(+value)
      || +value < min || (integer && !Number.isSafeInteger(+value))) {
    throw new Error(`${name} must be a ${integer ? 'safe integer' : 'finite number'} >= ${min}`)
  }
  return +value
}
function packageName(value) {
  required(value, 'package')
  if (!/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*$/.test(value)) throw new Error('invalid package name')
  return value
}
function options(args, allowed) {
  const positional = [], flags = {}
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { positional.push(...args.slice(i + 1)); break }
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    if (!Object.hasOwn(allowed, arg)) throw new Error(`unknown option ${arg}; use -- for literal text`)
    if (Object.hasOwn(flags, arg)) throw new Error(`duplicate option ${arg}`)
    flags[arg] = allowed[arg] ? required(args[++i], arg) : true
  }
  return { args: positional, flags }
}
function arity(args, min, max, usage) {
  if (args.length < min || args.length > max) throw new Error(`usage: adrive ${usage}`)
}


function helperHash() {
  let bytes
  try { bytes = readFileSync(localDex) } catch { throw new Error('helper missing: run ./build.sh first') }
  if (!bytes.includes(`adrive-protocol-${PROTOCOL}\0`)) {
    const built = bytes.toString('latin1').match(/adrive-protocol-(\d+)\0/)?.[1] ?? 'unknown'
    throw new Error(`helper/build/classes.dex does not match adrive.mjs (protocol ${built}, need ${PROTOCOL}): run ./build.sh`)
  }
  return createHash('md5').update(bytes).digest('hex')
}
const HOLDERS = [[/\bapp_process\b.*\bDump\b/, 'another adrive helper'], [/\bio\.appium\.uiautomator2\b/, 'Appium'],
  [/\bdev\.mobile\.maestro\b/, 'Maestro'], [/(?:^|[\s/])uiautomator(?:\s|$)|\bcommands\.uiautomator\b/, 'uiautomator'],
  [/(?:^|[\s/.])(?:am|Am)\s+instrument\b/, 'an instrumentation test']]
// Android allows one UiAutomation client at a time.
function automationBusy() {
  let ps = ''
  try { ps = sh('ps -A -w -o PID,ARGS; true') } catch {}
  for (const [pattern, name] of HOLDERS) {
    const pid = ps.split('\n').find((l) => pattern.test(l))?.trim().split(/\s+/)[0]
    if (pid) return `another UI automation client holds the device: ${name} (pid ${pid}); stop it, or run adb shell kill ${pid}, and retry`
  }
  return 'another UI automation client holds the device (uiautomator, Appium, Maestro or a test); stop it and retry'
}
function ensureHelper(hash = helperHash()) {
  const remote = sh(`md5sum ${remoteDex} 2>/dev/null; true`).split(' ')[0]
  if (remote !== hash) adb(['push', localDex, remoteDex])
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function forwardedPort(create = true) {
  // get-serialno fails with several devices, like the adb shell calls this forward stands in for.
  const serial = process.env.ANDROID_SERIAL || adb(['get-serialno']).trim()
  for (const line of adb(['forward', '--list']).split('\n')) {
    const [device, local, remote] = line.trim().split(/\s+/)
    if (remote === helperSocket && device === serial && /^tcp:\d+$/.test(local)) return +local.slice(4)
  }
  const port = create ? +adb(['forward', 'tcp:0', helperSocket]).trim() : 0
  return Number.isInteger(port) && port > 0 ? port : null
}
// Resolves null when nothing answers: adb closes the forward if the helper is not listening.
// An input the helper accepted but may have half done resolves { lost: true }.
function ask(port, request, timeout = 15000) {
  return new Promise((resolve) => {
    let data = ''
    const socket = connect({ host: '127.0.0.1', port })
    socket.setEncoding('utf8')
    socket.setTimeout(timeout, () => socket.destroy())
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on('data', (chunk) => { data += chunk })
    socket.on('error', () => {})
    socket.on('close', () => {
      const lines = data.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } })
      const reply = lines.filter((l) => !l?.accepted).at(-1)
      resolve(lines.some((l) => l?.accepted) && (!reply || (reply.restart && reply.delivered !== false)) ? { lost: true, error: reply?.error } : reply ?? null)
    })
  })
}
// The command the user ran, since longpress, slide and scroll reach the helper as swipes.
let acting
async function daemonAsk(fields) {
  if (process.env.ADRIVE_NO_DAEMON === '1') return null
  const idle = number(process.env.ADRIVE_DAEMON_IDLE ?? 30, 'ADRIVE_DAEMON_IDLE', 1)
  const hash = helperHash()
  try {
    const port = forwardedPort()
    if (!port) return null
    const request = { hash, protocol: PROTOCOL, ...fields }
    const timeout = 15000 + (fields.ms ?? 0) + (fields.timeoutMs ?? 0)
    const lost = (r) => Object.assign(new Error(`the adrive helper stopped during ${acting ?? fields.cmd}${r.error ? ` (${r.error})` : ''}, which may have happened; check the screen before retrying`), { fatal: true })
    let reply = await ask(port, request, timeout)
    if (reply?.lost) throw lost(reply)
    // A helper that lost UiAutomation before acting exits; a fresh one can redo the request.
    if (!reply || reply.error === 'stale' || reply.restart) {
      ensureHelper(hash)
      const pid = +sh(`${helperRun} --serve ${hash} ${idle} >/dev/null 2>&1 & echo $!`).trim()
      reply = null
      // Wait on the helper, not a timer: a one-shot run while it connects would fight it for UiAutomation.
      for (let i = 1; !reply; i++) {
        await sleep(100)
        reply = await ask(port, request, timeout)
        if (reply?.lost) throw lost(reply)
        if (reply) break
        if (i % 5 === 0 && pid > 0 && !sh(`kill -0 ${pid} 2>/dev/null && echo up; true`).includes('up')) return null
        if (i === 150) throw Object.assign(new Error('adrive helper did not start within 15 s; run adrive daemon stop'), { fatal: true })
      }
      if (reply.error === 'stale') throw Object.assign(new Error(`the helper on the device rejects this adrive (protocol ${PROTOCOL}): run ./build.sh, then adrive daemon stop`), { fatal: true })
    }
    return reply?.restart ? null : reply
  } catch (e) { if (e.fatal) throw e; return null }
}

// Event count at the last daemon read; a one-shot helper's count means nothing to the daemon.
let lastSeq
// The last read, so an action reuses its target lookup as the screen before.
let recent = null
let lastRead = null
function busyError() {
  return new Error(automationBusy() + (acting === 'type' ? '; type --keys still works for printable ASCII' : ''))
}
function helperOnce(flags, retry = !/--set-text|--gesture/.test(flags)) {
  ensureHelper()
  let out
  try { out = sh(`${helperRun}${flags}`) } catch (e) {
    if (/already registered/.test(e.message)) throw busyError()
    // ART on some emulators crashes in its JIT thread; a read is safe to redo.
    if (retry && /Segmentation fault|Aborted/.test(e.message)) return helperOnce(flags, false)
    throw e
  }
  try { return JSON.parse(out) } catch {
    // Without shell_v2, adb merges the helper's stderr into stdout and exits 0.
    if (/already registered/.test(out)) throw busyError()
    throw new Error('invalid helper JSON; rebuild with ./build.sh')
  }
}
async function dump(all = false, windows = false) {
  let result = await daemonAsk({ all, windows })
  if (result?.error) throw new Error(`adrive helper failed: ${result.error}`)
  lastSeq = result?.seq
  if (!result) {
    result = helperOnce(`${all ? ' --all' : ''}${windows ? ' --windows' : ''}`)
  }
  if (result.version !== 1 || !Array.isArray(result.windows)) throw new Error('unsupported helper output; rebuild with ./build.sh')
  delete result.seq
  if (!all) recent = { windows, data: result }
  lastRead = result
  return result
}

function nodeFlags(n, keys) {
  const out = keys.filter((key) => n[key])
  if (n.checkable) out.push(n.checked ? 'checked' : 'unchecked')
  if (!n.enabled) out.push('disabled')
  return out
}
function formatNode(n) {
  const fields = [n.class.split('.').at(-1)]
  for (const key of ['text', 'desc', 'id']) if (n[key]) fields.push(`${key}=${JSON.stringify(n[key])}`)
  fields.push(...nodeFlags(n, ['clickable', 'scrollable', 'editable', 'selected']), `@${n.x},${n.y}`, `[${n.left},${n.top},${n.right},${n.bottom}]`)
  return fields.join(' ')
}

async function find(query, nth = 0, windows = false, all = false) {
  const q = required(query, 'query').toLowerCase()
  const nodes = (await dump(all, windows)).windows.flatMap((w) => w.nodes.map((n) => ({ ...n, windowId: w.id })))
  const keys = (n) => [n.text, n.desc, n.id, n.id.split('/').at(-1)].map((s) => s.toLowerCase())
  let hits = nodes.filter((n) => keys(n).includes(q))
  if (!hits.length) hits = nodes.filter((n) => keys(n).some((k) => k.includes(q)))
  // Preserve window Z-order; prefer clickable matches within each window.
  const order = new Map(dumpWindowOrder(nodes))
  hits.sort((a, b) => order.get(a.windowId) - order.get(b.windowId) || Number(b.clickable) - Number(a.clickable))
  return hits[nth]
}
function dumpWindowOrder(nodes) {
  return [...new Set(nodes.map((n) => n.windowId))].map((id, i) => [id, i])
}
const ACTIONABLE = (n) => n.clickable || n.longClickable || n.editable || n.scrollable || n.checkable || /SeekBar|Slider/.test(n.class)
const same = (keys) => (a, b) => keys.every((k) => a[k] === b[k])
const sameBox = same(['class', 'id', 'left', 'top', 'right', 'bottom'])
const sameNode = same(['class', 'text', 'desc', 'id', 'left', 'top', 'right', 'bottom'])
const sameLabel = (a) => (b) => same(['class', 'text', 'desc', 'id'])(a, b)
// Not in /tmp: it is shared between users on Linux.
function refsFile() {
  const serial = process.env.ANDROID_SERIAL || adb(['get-serialno']).trim()
  const dir = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'adrive')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return join(dir, `refs-${createHash('md5').update(serial).digest('hex').slice(0, 12)}.json`)
}
function savedRefs() {
  try {
    const saved = JSON.parse(readFileSync(refsFile(), 'utf8'))
    return Array.isArray(saved?.refs) ? saved : null
  } catch { return null }
}
async function look(windows, data) {
  data ??= await dump(false, windows)
  const refs = data.windows.flatMap((w) => w.nodes.filter(ACTIONABLE).map((n) => ({ ...n, windowId: w.id })))
  writeFileSync(refsFile(), JSON.stringify({ windows, refs }))
  return refs
}
function describe(n) {
  const label = n.text || n.desc || n.id.split('/').at(-1)
  return [n.class.split('.').at(-1), ...(label ? [JSON.stringify(label)] : []),
    ...nodeFlags(n, ['editable', 'scrollable', 'selected'])].join(' ')
}
const formatRef = (n, i) => `[${i + 1}] ${describe(n)}`
async function resolveRef(ref, saved, nth, windows) {
  if (nth !== undefined) throw new Error('--nth does not apply to refs')
  if (windows !== saved.windows) throw new Error(`@${ref} is from \`adrive look${saved.windows ? ' --windows' : ''}\`; pass the same --windows, or look again`)
  const node = saved.refs[+ref - 1]
  if (!node) throw new Error(`@${ref} is not in the last look (${saved.refs.length} refs); run \`adrive look\``)
  // With --windows a ref stays in its own window, so it cannot jump to a lookalike in a dialog.
  const now = (await dump(false, windows)).windows.filter((w) => !windows || w.id === node.windowId).flatMap((w) => w.nodes)
  const found = now.find((n) => sameNode(n, node)) ?? sameIdInPlace(node, saved, now) ?? follow(`@${ref} ${formatRef(node, +ref - 1)}`, node, saved, now)
  const moved = (found.x !== node.x || found.y !== node.y) && ` (@${ref} moved from @${node.x},${node.y})`
  return { ...found, line: formatNode(found) + (moved || '') }
}
// A unique ID keeps the ref through a live label like "Downloading 42%", but only in the same box.
function sameIdInPlace(node, saved, now) {
  if (!node.id || saved.refs.filter((n) => n.id === node.id).length !== 1) return undefined
  const byId = now.filter((n) => n.id === node.id)
  return byId.length === 1 && sameBox(byId[0], node) ? byId[0] : undefined
}
const inside = (outer, n) => outer !== n && outer.left <= n.left && outer.top <= n.top && outer.right >= n.right && outer.bottom >= n.bottom
function follow(name, node, saved, now) {
  const fail = (why) => { throw new Error(`${name} ${why}; run \`adrive look\``) }
  if (!(node.text || node.desc || node.id)) fail('moved and has no label to follow')
  if (saved.refs.filter(sameLabel(node)).length > 1) fail('moved and the last look had others like it')
  // A list recycles rows, so a lookalike after a scroll may be a different row.
  if (saved.refs.some((n) => n.scrollable && n.windowId === node.windowId && inside(n, node))) fail('moved inside a scrolling list')
  const hits = now.filter((n) => ACTIONABLE(n) && sameLabel(node)(n))
  if (!hits.length) fail('is gone or changed its label')
  if (hits.length > 1) fail(`moved and now matches ${hits.length} elements`)
  return hits[0]
}
async function point(target, nth, windows) {
  required(target, 'target')
  const ref = target.match(/^@(\d+)$/)
  // Text like "@2024" is still matched as text until the first look.
  const saved = ref && savedRefs()
  if (saved) return resolveRef(ref[1], saved, nth, windows)
  const m = target.match(/^(-?\d+),(-?\d+)$/)
  if (m) return { x: number(m[1], 'x', -2147483648), y: number(m[2], 'y', -2147483648) }
  const node = await find(target, nth, windows)
  if (!node) throw new Error(ref ? `no refs yet and no element matches "${target}"; run \`adrive look\`` : `no element matches "${target}" — run \`adrive ui\``)
  return { ...node, line: formatNode(node) }
}

// --wait reuses the read it ended on; on a timeout it returns that screen and the error.
async function read(query, all, windows) {
  if (!query) return { data: await dump(all, windows) }
  try { await waitFor(query, 10, true, windows, all) } catch (e) {
    if (!lastRead || !e.message.startsWith('timed out')) throw e
    return { data: lastRead, error: e }
  }
  return { data: lastRead }
}

// `wm size` is always portrait; the display's cur= size follows rotation.
function screenSize() {
  const m = sh('dumpsys window displays').match(/\bcur=(\d+)x(\d+)/) ?? sh('wm size').match(/(\d+)x(\d+)\s*$/)
  if (!m) throw new Error('could not read the screen size from dumpsys window or wm size')
  return { w: +m[1], h: +m[2] }
}

async function waitFor(query, seconds, present, windows, all = false) {
  const end = Date.now() + seconds * 1000
  while (Date.now() < end) {
    const start = Date.now()
    if (!!(await find(query, 0, windows, all)) === present) return
    const left = end - Date.now()
    // The daemon answers when the screen changes; at most 10 reads a second on animating screens.
    const changed = lastSeq !== undefined && left > 0 && await daemonAsk({ cmd: 'change', seq: lastSeq, timeoutMs: Math.min(left, 10000) })
    await sleep(changed ? 100 - (Date.now() - start) : 300)
  }
  throw new Error(`timed out waiting for "${query}" to ${present ? 'appear' : 'disappear'}`)
}

const SETTLE_MS = 2000, QUIET_MS = 300, RENDER_MS = 1000
const ACTIONS = new Set(['tap', 'longpress', 'slide', 'drag', 'pinch', 'type', 'swipe', 'scroll', 'key', 'reload'])
const box = (n) => [n.class, n.id, n.left, n.top, n.right, n.bottom].join('|')
const nodeKey = (n) => `${box(n)}|${n.text}|${n.desc}|${!!n.checked}|${!!n.selected}`
const nodesOf = (data) => data.windows.flatMap((w) => w.nodes)
const layout = (nodes) => nodes.map(box).sort().join('\n')
// Settled: no accessibility event for QUIET_MS, or the same layout for QUIET_MS while labels animate.
async function settle(windows, start, min = 0) {
  const end = start + min + SETTLE_MS, early = start + min
  let data = await dump(false, windows), nodes = nodesOf(data), stable = Date.now()
  const flips = new Map()
  let reads = 0
  const done = (settled) => ({ data, nodes, settled, animating: new Set([...flips].filter(([, c]) => c > 1).map(([b]) => b)) })
  while (Date.now() < end) {
    const seq = lastSeq, left = end - Date.now()
    if (seq !== undefined && (await daemonAsk({ cmd: 'change', seq, timeoutMs: Math.min(QUIET_MS, left) }))?.seq === seq) {
      if (Date.now() >= early) return done(left >= QUIET_MS)
      continue
    }
    if (seq === undefined) await sleep(Math.min(100, left))
    data = await dump(false, windows)
    const next = nodesOf(data), last = new Set(nodes.map(nodeKey))
    if (layout(next) !== layout(nodes)) stable = Date.now()
    for (const n of next) if (!last.has(nodeKey(n))) flips.set(box(n), (flips.get(box(n)) ?? 0) + 1)
    nodes = next
    // Two reads, so a label changing on every read is seen twice and counted as animating.
    if (++reads >= 2 && Date.now() - stable >= QUIET_MS && Date.now() >= early) return done(true)
  }
  return done(false)
}
// Type -1 is the active window; with --windows the topmost can be the keyboard or status bar.
const appPackage = (data) => data.windows.find((w) => w.type === 1 || w.type === -1)?.package ?? null
function screenDiff(beforeData, { data, nodes, settled, animating }) {
  const keyed = (list) => new Map(list.map((n) => [nodeKey(n), n]))
  const was = keyed(nodesOf(beforeData)), now = keyed(nodes)
  let appeared = [...now].filter(([k]) => !was.has(k)).map(([, n]) => n)
  let gone = [...was].filter(([k]) => !now.has(k)).map(([, n]) => n)
  // A label that changed more than once while settling is an animation, not a result.
  const changed = []
  for (const to of appeared) {
    const from = gone.find((g) => box(g) === box(to))
    if (from) changed.push({ from, to })
  }
  const paired = new Set(changed.flatMap((c) => [c.from, c.to]))
  appeared = appeared.filter((n) => !paired.has(n))
  gone = gone.filter((n) => !paired.has(n))
  const from = appPackage(beforeData), to = appPackage(data)
  return { settled, ...(from !== to && { left: { from, to } }),
    appeared, gone, changed: changed.filter((c) => !animating.has(box(c.to))) }
}
// A new screen would list every node; the full lists stay in --json.
function capped(list, name, line) {
  const out = list.slice(0, 10).map((x) => `${name}: ${line(x)}`)
  if (list.length > 10) out.push(`${name}: ${list.length - 10} more`)
  return out
}
function changeTo({ from, to }) {
  const parts = from.text !== to.text || from.desc !== to.desc ? [JSON.stringify(to.text || to.desc)] : []
  if (!!from.checked !== !!to.checked) parts.push(to.checked ? 'checked' : 'unchecked')
  if (!!from.selected !== !!to.selected) parts.push(to.selected ? 'selected' : 'not selected')
  return parts.join(' ')
}
function formatDiff(d) {
  const lines = [...(d.left ? [`left ${d.left.from ?? 'no window'} -> ${d.left.to ?? 'no window'}`] : []),
    ...capped(d.appeared, 'appeared', describe), ...capped(d.gone, 'gone', describe),
    ...capped(d.changed, 'changed', (c) => `${describe(c.from)} -> ${changeTo(c)}`)]
  if (!lines.length) lines.push('no change')
  if (!d.settled) lines.push(`still changing after ${SETTLE_MS / 1000} s`)
  return lines.join('\n')
}

const KEYS = { back: 4, home: 3, enter: 66, del: 67, tab: 61 }

// One socket round trip through the daemon instead of spawning `input` on the device.
async function inject(request, ...fallback) {
  const reply = await daemonAsk(request)
  if (reply?.ok) return
  if (reply?.error && !reply.restart) throw new Error(`adrive helper failed: ${reply.error}`)
  shell('input', ...fallback)
}
async function setText(text, append) {
  let reply = await daemonAsk({ cmd: 'text', text, append })
  if (!reply) {
    // Empty base64 would leave the helper without an argument.
    reply = helperOnce(` --set-text ${Buffer.from(text).toString('base64') || '-'}${append ? ' --append' : ''}`)
  }
  if (reply.error) throw new Error(`adrive helper failed: ${reply.error}`)
  return reply
}
const swipe = (x1, y1, x2, y2, ms) => inject({ cmd: 'swipe', x1, y1, x2, y2, ms }, 'swipe', x1, y1, x2, y2, ms)
// `input` has no multi-touch, so without the daemon a one-shot helper plays the gesture.
async function gesture(pointers) {
  const ms = Math.max(...pointers.map((p) => p.at(-1)[0]))
  const reply = await daemonAsk({ cmd: 'gesture', pointers, ms }) ?? helperOnce(` --gesture ${Buffer.from(JSON.stringify(pointers)).toString('base64')}`)
  if (reply.error) throw new Error(`adrive helper failed: ${reply.error}`)
  if (!reply.ok) throw new Error('Android refused the gesture before it started')
}

function foreground() {
  const focus = shell('dumpsys', 'window').match(/mCurrentFocus=Window\{[^\n}]*\s([A-Za-z_][\w.]*)\/([^\s}]+)}/)
  if (!focus) throw new Error('no focused app; specify --package <package> for diagnostics')
  return `${packageName(focus[1])}/${focus[2]}`
}
const pkgArg = (arg) => packageName(arg ?? foreground().split('/')[0])

// Node 18 has no WebSocket client; one small masked text frame is all Metro needs.
function wsFrame(text) {
  const data = Buffer.from(text), mask = randomBytes(4)
  return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, data.map((b, i) => b ^ mask[i % 4])])
}
// Metro relays a broadcast on its /message socket to every app connected to it.
function metroReload(port) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/message', timeout: 2000,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } })
    req.on('upgrade', (_res, socket) => {
      socket.on('error', () => {})
      socket.end(wsFrame('{"version":2,"method":"reload"}'), resolve)
      setTimeout(() => socket.destroy(), 1000).unref()
    })
    req.on('response', (res) => { res.resume(); reject(new Error(`no Metro message socket on port ${port} (HTTP ${res.statusCode})`)) })
    req.on('timeout', () => req.destroy(new Error(`Metro did not answer on port ${port}`)))
    req.on('error', (e) => reject(new Error(`no Metro on port ${port} (${e.code ?? e.message})`)))
    req.end()
  })
}
// React Native logs this line each time its JS starts; counting from a mark survives ring-buffer rotation.
function jsStarts(pid, since) {
  return (sh(`logcat -d -v brief -t ${since} --pid=${pid} -s ReactNativeJS:I; true`).match(/Running "/g) ?? []).length
}
function mark() {
  const s = sh('date +%s').trim()
  if (!/^\d+$/.test(s)) throw new Error(`could not read the device clock: ${s}`)
  return `${s}.000`
}
async function restarted(pid, since, before, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (jsStarts(pid, since) > before) return true
  return false
}
// Metro first; the dev menu when Metro is unreachable or the app ignores it.
async function reload(pkg, port) {
  const id = pid(pkg), since = mark()
  let before = jsStarts(id, since), why
  try {
    await metroReload(port)
    // Metro rebuilds the bundle before the app restarts, which takes a while after big edits.
    if (await restarted(id, since, before, 15000)) return `reloaded ${pkg} through Metro on port ${port}`
    why = `${pkg} did not reload through Metro on port ${port} within 15 s`
  } catch (e) { why = e.message }
  if (foreground().split('/')[0] !== pkg) throw new Error(`${why}; bring ${pkg} to the foreground to reload it through its dev menu`)
  before = jsStarts(id, since)
  await inject({ cmd: 'key', key: '82' }, 'keyevent', 82)
  // An item only React Native's dev menu has, so another app's "Reload" is never tapped.
  try { await waitFor('Change Bundle Location', 3, true, false) } catch (e) {
    if (!e.message.startsWith('timed out')) throw e
    await inject({ cmd: 'key', key: '4' }, 'keyevent', 4)
    throw new Error(`${why}, and the menu key opened no React Native dev menu; is this a debug build?`)
  }
  const p = await point('Reload', undefined, false)
  await inject({ cmd: 'tap', x: p.x, y: p.y }, 'tap', p.x, p.y)
  if (!await restarted(id, since, before, 10000)) throw new Error(`tapped Reload in the dev menu, but ${pkg} did not restart its JS within 10 s`)
  return `reloaded ${pkg} through the dev menu (${why})`
}

function pid(pkg) {
  const p = sh(`pidof ${quote(pkg)}; true`).trim().split(/\s+/)[0]
  if (!/^\d+$/.test(p)) throw new Error(`${pkg} is not running`)
  return p
}
function log(pkg, pattern, lines) {
  const regex = pattern ? new RegExp(pattern, 'i') : null
  let out = adb(['logcat', '-d', '-v', 'time', `--pid=${pid(pkg)}`]).split('\n')
  if (regex) out = out.filter((l) => regex.test(l))
  return out.filter(Boolean).slice(-lines).join('\n')
}
function crash(pkg) {
  const crashes = adb(['logcat', '-d', '-b', 'crash', '-v', 'threadtime'])
    .split(/(?=^\S+ \S+ +\d+ +\d+ E AndroidRuntime: FATAL EXCEPTION)/m)
    .filter((c) => {
      const process = c.match(/ E AndroidRuntime: Process: ([^,\s]+), PID: \d+/)?.[1]
      return process === pkg || process?.startsWith(`${pkg}:`)
    })
  const anr = sh(`dumpsys activity processes ${quote(pkg)} | grep -iA3 "notResponding\\|crashing"; true`).trim()
  return [crashes.at(-1)?.trim() || `no Java crash for ${pkg} in the crash buffer`, anr && `ANR/crash state:\n${anr}`]
    .filter(Boolean).join('\n\n')
}

function perf(pkg) {
  const p = pid(pkg)
  const threads = sh(`top -H -b -n 1 -p ${p} -s 2 -o TID,%CPU,CMD | sed -n '/TID/,$p' | head -16`).trim()
  const mem = sh(`dumpsys meminfo ${quote(pkg)} | grep -E "TOTAL PSS|Native Heap|Java Heap|Graphics"; true`).trim()
  const frames = sh(`dumpsys gfxinfo ${quote(pkg)} | grep -E "Total frames|Janky frames|50th|90th|99th"; true`).trim()
  return `CPU by thread (pid ${p}):\n${threads}\n\nMemory:\n${mem}\n\nFrames:\n${frames || 'no frames rendered'}`
}

const STEP_COMMANDS = new Set(['look', 'tap', 'longpress', 'slide', 'drag', 'pinch', 'type', 'swipe', 'scroll', 'key', 'wait', 'gone', 'shot', 'snap', 'launch', 'stop', 'open'])
function parseSteps(text) {
  let list
  try { list = JSON.parse(text) } catch { throw new Error('steps must be a JSON array') }
  if (!Array.isArray(list) || !list.length) throw new Error('steps must be a nonempty JSON array')
  return list.map((raw, i) => {
    const step = Array.isArray(raw) ? { do: raw } : raw
    if (!step || !Array.isArray(step.do) || !step.do.every((a) => typeof a === 'string') || !STEP_COMMANDS.has(step.do[0])) {
      throw new Error(`step ${i + 1}: expected ["command", ...args] or {"do": [...], "settle": seconds}`)
    }
    const settle = number(step.settle ?? 0, `step ${i + 1} settle`, 0, false)
    if (step.do[0] !== 'snap') {
      if (step.mask !== undefined || step.threshold !== undefined) throw new Error(`step ${i + 1}: mask and threshold apply to snap only`)
      return { args: step.do, settle }
    }
    // The name becomes a file name.
    if (step.do.length !== 2 || !/^[\w-][\w.-]*$/.test(step.do[1])) throw new Error(`step ${i + 1}: expected ["snap", "name"] with letters, digits, _ . -`)
    if (step.mask !== undefined && (!Array.isArray(step.mask) || !step.mask.every((m) => typeof m === 'string' && m))) throw new Error(`step ${i + 1}: mask must be a list of refs, queries or left,top,right,bottom`)
    const threshold = number(step.threshold ?? SNAP_THRESHOLD, `step ${i + 1} threshold`, 0, false)
    if (threshold > 1) throw new Error(`step ${i + 1}: threshold must be <= 1`)
    return { args: step.do, settle, mask: step.mask ?? [], threshold }
  })
}

// CPU ticks per thread name, from /proc/<pid>/task/*/stat lines.
function threadTicks(text) {
  const ticks = new Map()
  for (const line of text.split('\n')) {
    const open = line.indexOf('('), close = line.lastIndexOf(')')
    if (open < 0 || close < open) continue
    const fields = line.slice(close + 2).split(' ')
    ticks.set(line.slice(0, open).trim(), { name: line.slice(open + 1, close), ticks: +fields[11] + +fields[12] })
  }
  return ticks
}
// Stats before the gfxinfo reset close the previous step; stats after it open the next one.
function sample(pkg) {
  // Threads can exit between the glob and the read.
  const stat = 'cat /proc/$p/task/*/stat 2>/dev/null; true'
  const out = adb(['shell', `p=$(pidof ${quote(pkg)} | cut -d' ' -f1); echo "pid $p"; [ -n "$p" ] || exit 0; ${stat}; echo ---; `
    + `dumpsys meminfo $p | grep -E 'TOTAL PSS:|^ +TOTAL '; echo ---; dumpsys gfxinfo ${quote(pkg)} reset; echo ---; ${stat}`], { timeout: 45000 })
  const [head, mem = '', gfx = '', next = ''] = out.split(/^---$/m)
  const pid = Number(head.match(/^pid (\d+)/m)?.[1]) || null
  const total = gfx.match(/Total frames rendered: (\d+)/)
  // With no frames, gfxinfo reports its largest bucket as every percentile.
  const num = (re) => { const m = total && +total[1] && gfx.match(re); return m ? +m[1] : null }
  return { pid, end: threadTicks(head), start: threadTicks(next),
    pss: Number(mem.match(/TOTAL PSS:\s+(\d+)/)?.[1] ?? mem.match(/^\s*TOTAL\s+(\d+)/m)?.[1]) || null,
    frames: { total: total ? +total[1] : null, janky: num(/Janky frames: (\d+)/) ?? (total ? 0 : null),
      p50: num(/50th percentile: (\d+)ms/), p90: num(/90th percentile: (\d+)ms/), p99: num(/99th percentile: (\d+)ms/) } }
}
function measure(before, after) {
  if (!before.pid || before.pid !== after.pid) return { cpuMs: null, threads: [] }
  const byName = new Map()
  for (const [tid, t] of after.end) {
    const ms = (t.ticks - (before.start.get(tid)?.ticks ?? 0)) * 10
    if (ms > 0) byName.set(t.name, (byName.get(t.name) ?? 0) + ms)
  }
  const threads = [...byName].map(([name, ms]) => ({ name, ms })).sort((a, b) => b.ms - a.ms)
  return { cpuMs: threads.reduce((sum, t) => sum + t.ms, 0), threads }
}

const PERFETTO_OUT = '/data/misc/perfetto-traces/adrive.perfetto-trace'
function startTrace(pkg) {
  const pid = sh(`perfetto --background -o ${PERFETTO_OUT} -t 600s -b 64mb --app ${quote(pkg)} sched freq idle am wm gfx view input dalvik binder_driver 2>&1`).trim()
  if (!/^\d+$/.test(pid)) throw new Error(`perfetto failed to start: ${pid}`)
  return pid
}
async function stopTrace(pid, file) {
  sh(`kill -TERM ${pid}`)
  // perfetto writes the trace only after it exits, which can take seconds.
  for (let i = 0; sh(`kill -0 ${pid} 2>/dev/null && echo up; true`).includes('up'); i++) {
    if (i === 120) throw new Error(`perfetto did not finish within 60 s; the trace is at ${PERFETTO_OUT}`)
    await sleep(500)
  }
  adb(['pull', PERFETTO_OUT, file], { timeout: 60000 })
  sh(`rm -f ${PERFETTO_OUT}`)
  if (!statSync(file).size) throw new Error('perfetto wrote an empty trace')
}

const label = (args) => args.map((a) => /^[\w.,:/-]+$/.test(a) ? a : JSON.stringify(a)).join(' ')
function formatStep(s) {
  const f = s.frames, lines = [`${s.step} ${label(s.args)}  ${(s.ms / 1000).toFixed(2)} s${s.error ? `  FAILED: ${s.error}` : ''}`]
  if (s.args[0] === 'snap' && s.output) lines.push(`  ${s.output}`)
  lines.push(f.total === null ? '  frames: none reported' : !f.total ? '  frames 0'
    : `  frames ${f.total}, janky ${f.janky}, p50 ${f.p50} ms, p90 ${f.p90} ms, p99 ${f.p99} ms`)
  if (s.cpuMs !== null) {
    const top = s.threads.slice(0, 4).map((t) => `${t.name} ${t.ms}`).join(', ')
    lines.push(`  cpu ${s.cpuMs} ms (${Math.round(s.cpuMs / s.ms * 100)}%)${top ? `: ${top}` : ''}`)
  } else lines.push('  cpu: app not running for the whole step')
  if (s.pssKb !== null) lines.push(`  pss ${(s.pssKb / 1024).toFixed(1)} MB${s.pssDeltaKb === null ? '' : ` (${s.pssDeltaKb >= 0 ? '+' : ''}${(s.pssDeltaKb / 1024).toFixed(1)})`}`)
  return lines.join('\n')
}

// Smallest change worth flagging per metric, so tiny but significant shifts are ignored.
const METRICS = { p90: { unit: 'ms', min: 2 }, janky: { unit: 'frames', min: 1 }, cpuMs: { unit: 'ms', min: 20 }, pssKb: { unit: 'KB', min: 2048 } }
const metricsOf = (s) => ({ p90: s.frames.p90, janky: s.frames.janky, cpuMs: s.cpuMs, pssKb: s.pssKb })
const median = (xs) => { const a = [...xs].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2 }
// One-sided Mann–Whitney U, normal approximation with tie and continuity correction: is b larger than a?
function mannWhitney(a, b) {
  const all = [...a.map((v) => [v, 0]), ...b.map((v) => [v, 1])].sort((x, y) => x[0] - y[0])
  const ranks = new Array(all.length)
  let ties = 0
  for (let i = 0; i < all.length;) {
    let j = i
    while (j < all.length && all[j][0] === all[i][0]) j++
    for (let k = i; k < j; k++) ranks[k] = (i + j + 1) / 2
    ties += (j - i) ** 3 - (j - i)
    i = j
  }
  const n1 = a.length, n2 = b.length, n = n1 + n2
  const u = all.reduce((sum, [, g], k) => sum + (g ? ranks[k] : 0), 0) - n2 * (n2 + 1) / 2
  const sd = Math.sqrt(n1 * n2 / 12 * (n + 1 - ties / (n * (n - 1))))
  if (!sd) return 0.5
  const z = (u - n1 * n2 / 2 - 0.5) / sd
  return 0.5 * erfc(z / Math.SQRT2)
}
function erfc(x) {
  const t = 1 / (1 + 0.5 * Math.abs(x))
  const y = t * Math.exp(-x * x - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806
    + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))))
  return x >= 0 ? y : 2 - y
}
// 95% bootstrap interval for the change in median; seeded to be reproducible.
function bootstrap(a, b, rounds = 2000) {
  let seed = 0x9e3779b9
  const rand = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const pick = (xs) => xs.map(() => xs[Math.floor(rand() * xs.length)])
  const diffs = Array.from({ length: rounds }, () => median(pick(b)) - median(pick(a))).sort((x, y) => x - y)
  return [diffs[Math.floor(rounds * 0.025)], diffs[Math.ceil(rounds * 0.975) - 1]]
}
// Smallest one-sided p Mann–Whitney can give for these sample sizes.
const minP = (n1, n2) => 0.5 * erfc((n1 * n2 / 2 - 0.5) / Math.sqrt(n1 * n2 * (n1 + n2 + 1) / 12) / Math.SQRT2)
const alpha = (steps) => 0.05 / (steps * Object.keys(METRICS).length)
function samplesOf(rounds, steps) {
  return rounds[0].map((s, i) => ({ args: s.args, settle: steps[i].settle, samples: Object.fromEntries(Object.keys(METRICS).map((m) =>
    [m, rounds.map((r) => metricsOf(r[i])[m]).filter((v) => v !== null && v !== undefined)])) }))
}
function readBaseline(file, steps, pkg, repeat) {
  let base
  try { base = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { throw new Error(`cannot read baseline ${file}: ${e.message}`) }
  if (base?.version !== 1 || !Array.isArray(base.steps)) throw new Error(`${file} is not an adrive run --save file`)
  if (base.package !== pkg) throw new Error(`baseline was saved for ${base.package}, not ${pkg}`)
  if (base.steps.length !== steps.length) throw new Error(`baseline has ${base.steps.length} steps, the run has ${steps.length}`)
  steps.forEach((s, i) => {
    if (label(base.steps[i].args ?? []) !== label(s.args)) throw new Error(`baseline step ${i + 1} is ${label(base.steps[i].args ?? [])}, not ${label(s.args)}`)
    if ((base.steps[i].settle ?? 0) !== s.settle) throw new Error(`baseline step ${i + 1} settles ${base.steps[i].settle ?? 0} s, not ${s.settle} s`)
  })
  const saved = Number.isSafeInteger(base.repeat) ? base.repeat : 1
  if (minP(saved, repeat) >= alpha(steps.length)) {
    let need = 2
    while (minP(saved, need) >= alpha(steps.length) && need < 1000) need++
    throw new Error(minP(saved, 1000) >= alpha(steps.length)
      ? `the baseline has ${saved} rounds, too few to detect a change over ${steps.length} steps; save it again with a higher --repeat`
      : `--repeat ${repeat} against ${saved} baseline rounds cannot detect a change over ${steps.length} steps; use --repeat ${need} or more`)
  }
  return base
}
function compare(base, current) {
  return current.map((s, i) => ({ step: i + 1, args: s.args, metrics: Object.entries(METRICS).map(([name, { unit, min }]) => {
    const a = base.steps[i].samples?.[name] ?? [], b = s.samples[name]
    if (minP(a.length, b.length) >= alpha(current.length)) return { name, unit, verdict: 'too few samples', base: a.length, now: b.length }
    const [low, high] = bootstrap(a, b), change = median(b) - median(a)
    const wins = a.reduce((n, x) => n + b.filter((y) => y > x).length - b.filter((y) => y < x).length, 0)
    const delta = wins / (a.length * b.length), up = mannWhitney(a, b), down = mannWhitney(b, a)
    const verdict = up < alpha(current.length) && change >= min && low > 0 ? 'regression'
      : down < alpha(current.length) && -change >= min && high < 0 ? 'improvement' : 'no change'
    return { name, unit, before: median(a), after: median(b), change, ci: [low, high], delta, p: Math.min(up, down), verdict }
  }) }))
}
const signed = (x) => `${x >= 0 ? '+' : ''}${+x.toFixed(1)}`
function formatComparison(c) {
  return [`${c.step} ${label(c.args)}`, ...c.metrics.map((m) => m.verdict === 'too few samples'
    ? `  ${m.name}: too few samples (${m.base} before, ${m.now} now)`
    : `  ${m.name} ${+m.before.toFixed(1)} -> ${+m.after.toFixed(1)} ${m.unit} (${signed(m.change)}, 95% CI ${signed(m.ci[0])}..${signed(m.ci[1])}, delta ${m.delta.toFixed(2)}, p ${m.p.toPrecision(2)})${m.verdict === 'no change' ? '' : `  ${m.verdict.toUpperCase()}`}`)].join('\n')
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0 })
const crc32 = (buf) => { let c = ~0; for (const b of buf) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8); return ~c >>> 0 }
// 8-bit, or 1-, 2- and 4-bit grey and palette, as image optimizers write; not interlaced. Returns RGB with alpha 255.
function readPng(buf) {
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG')
  let width, height, depth, type, interlace, palette
  const idat = []
  for (let at = 8; at + 8 <= buf.length;) {
    const len = buf.readUInt32BE(at), kind = buf.toString('latin1', at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len)
    if (kind === 'IHDR') [width, height, depth, type, interlace] = [data.readUInt32BE(0), data.readUInt32BE(4), data[8], data[9], data[12]]
    else if (kind === 'PLTE') palette = data
    else if (kind === 'IDAT') idat.push(data)
    else if (kind === 'IEND') break
    at += 12 + len
  }
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type]
  if (!channels || interlace || !(depth === 8 || (channels === 1 && [1, 2, 4].includes(depth))) || (type === 3 && !palette)) {
    throw new Error(`unsupported PNG: bit depth ${depth}, color type ${type}${interlace ? ', interlaced' : ''}`)
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = Math.ceil(width * channels * depth / 8), bpp = Math.max(1, channels * depth / 8)
  if (raw.length < (stride + 1) * height) throw new Error('truncated PNG')
  const data = Buffer.alloc(width * height * 4, 255)
  let prev = new Uint8Array(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    if (filter > 4) throw new Error(`bad PNG filter ${filter}`)
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
      if (filter === 1) line[i] += a
      else if (filter === 2) line[i] += b
      else if (filter === 3) line[i] += (a + b) >> 1
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        line[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      }
    }
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4
      if (channels >= 3) { line.copy(data, at, x * channels, x * channels + 3); continue }
      const v = depth === 8 ? line[x * channels] : (line[(x * depth) >> 3] >> (8 - depth - (x * depth) % 8)) & ((1 << depth) - 1)
      if (type === 3) palette.copy(data, at, v * 3, v * 3 + 3)
      else data.fill(Math.round(v * 255 / ((1 << depth) - 1)), at, at + 3)
    }
    prev = line
  }
  return { width, height, data }
}
function writePng({ width, height, data }) {
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) data.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  const chunk = (kind, body) => {
    const head = Buffer.alloc(4), tail = Buffer.alloc(4), typed = Buffer.concat([Buffer.from(kind, 'latin1'), body])
    head.writeUInt32BE(body.length)
    tail.writeUInt32BE(crc32(typed))
    return Buffer.concat([head, typed, tail])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
// A pixel changed when a channel moved more than SNAP_TOLERANCE; antialiasing and dithering stay under it.
const SNAP_TOLERANCE = 32, SNAP_THRESHOLD = 0.001
// The diff image: the baseline faded to grey, changed pixels red, masked ones blue.
function diffImages(base, now, masks) {
  const { width, height } = base, masked = new Uint8Array(width * height), image = Buffer.alloc(width * height * 4)
  for (const [l, t, r, b] of masks) {
    for (let y = Math.max(0, t); y < Math.min(height, b); y++) masked.fill(1, y * width + Math.max(0, l), y * width + Math.max(0, Math.min(width, r)))
  }
  let changed = 0, compared = 0
  for (let p = 0, i = 0; p < masked.length; p++, i += 4) {
    const grey = 160 + ((base.data[i] * 77 + base.data[i + 1] * 150 + base.data[i + 2] * 29) >> 10)
    let rgb = [grey, grey, grey]
    if (masked[p]) rgb = [grey >> 1, grey >> 1, 255]
    else {
      compared++
      if (Math.max(Math.abs(base.data[i] - now.data[i]), Math.abs(base.data[i + 1] - now.data[i + 1]), Math.abs(base.data[i + 2] - now.data[i + 2])) > SNAP_TOLERANCE) {
        changed++
        rgb = [255, 0, 0]
      }
    }
    image[i] = rgb[0]; image[i + 1] = rgb[1]; image[i + 2] = rgb[2]; image[i + 3] = 255
  }
  return { changed, compared, ratio: compared ? changed / compared : 0, image: { width, height, data: image } }
}
// The keyboard and the system bars are not the app's pixels; a system dialog or the shade over the app is a change.
function systemBars(data, width, height) {
  const bounds = (nodes) => [Math.min(...nodes.map((n) => n.left)), Math.min(...nodes.map((n) => n.top)), Math.max(...nodes.map((n) => n.right)), Math.max(...nodes.map((n) => n.bottom))]
  const bar = ([l, t, r, b]) => (l <= 0 && r >= width && (t <= 0 || b >= height) && b - t < 0.15 * height)
    || (t <= 0 && b >= height && (l <= 0 || r >= width) && r - l < 0.15 * width)
  return data.windows.filter((w) => w.nodes.length && w.type !== 1 && w.type !== -1)
    .map((w) => [w.type, bounds(w.nodes)]).filter(([type, rect]) => type === 2 || bar(rect)).map(([, rect]) => rect)
}
async function snapMasks(list, width, height) {
  const rects = systemBars(await dump(true, true), width, height)
  for (const mask of list) {
    const r = mask.match(/^(-?\d+),(-?\d+),(-?\d+),(-?\d+)$/)
    if (r) { rects.push(r.slice(1).map(Number)); continue }
    const n = await point(mask, undefined, false).catch((e) => { throw new Error(`mask ${mask}: ${e.message}`) })
    if (!n.line) throw new Error(`mask ${mask} must be an element or left,top,right,bottom`)
    rects.push([n.left, n.top, n.right, n.bottom])
  }
  return rects
}
const percent = (x) => `${+(x * 100).toFixed(3)}%`
async function snap({ args: [, name], mask = [], threshold = SNAP_THRESHOLD }, dir, update) {
  const file = join(dir, `${name}.png`), actual = join(dir, `${name}.actual.png`), diff = join(dir, `${name}.diff.png`)
  const png = adb(['exec-out', 'screencap', '-p'], { binary: true })
  const clean = () => { rmSync(actual, { force: true }); rmSync(diff, { force: true }) }
  if (update) {
    readPng(png)
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, png)
    clean()
    return `snap ${name}: wrote ${file}`
  }
  let base
  try { base = readPng(readFileSync(file)) } catch (e) {
    throw new Error(e.code === 'ENOENT' ? `snap ${name}: no baseline ${file}; run with --update-snapshots` : `snap ${name}: cannot read ${file}: ${e.message}`)
  }
  const now = readPng(png)
  if (now.width !== base.width || now.height !== base.height) {
    writeFileSync(actual, png)
    throw new Error(`snap ${name}: the screen is ${now.width}x${now.height}, the baseline ${base.width}x${base.height}; see ${actual}`)
  }
  const d = diffImages(base, now, await snapMasks(mask, now.width, now.height))
  // A screen that is mostly masked would pass whatever it shows.
  if (d.compared < now.width * now.height / 2) throw new Error(`snap ${name}: masks cover ${percent(1 - d.compared / (now.width * now.height))} of the screen; mask less`)
  if (d.ratio > threshold) {
    writeFileSync(actual, png)
    writeFileSync(diff, writePng(d.image))
    throw new Error(`snap ${name}: ${percent(d.ratio)} of pixels changed, above ${percent(threshold)}; see ${diff}`)
  }
  clean()
  return `snap ${name}: ${percent(d.ratio)} of pixels changed (limit ${percent(threshold)})`
}

// Settle reads would add accessibility work to the app's measured CPU and frames.
let measuring = false
async function runSteps(steps, pkg, trace, json, { repeat = 1, save, baseline, snapshots = 'snapshots', update = false } = {}) {
  if (trace && repeat > 1) throw new Error('--trace records one round; drop --repeat or --trace')
  const base = baseline && readBaseline(baseline, steps, pkg, repeat)
  const tracer = trace && startTrace(pkg)
  measuring = true
  const rounds = []
  let failure
  // Whatever fails, the trace is stopped and the steps measured so far are reported.
  try {
    let before = sample(pkg)
    for (let r = 0; r < repeat && !failure; r++) {
      const results = []
      rounds.push(results)
      if (repeat > 1 && !json) console.log(`round ${r + 1}/${repeat}`)
      for (const [i, step] of steps.entries()) {
        const start = Date.now(), output = [], print = console.log
        let error
        console.log = (...a) => output.push(a.join(' '))
        try { await (step.args[0] === 'snap' ? snap(step, snapshots, update).then((line) => console.log(line)) : main(step.args)) } catch (e) { error = e } finally { console.log = print }
        await sleep(step.settle * 1000)
        const ms = Date.now() - start
        const after = sample(pkg)
        results.push({ step: i + 1, args: step.args, ms, ...measure(before, after), frames: after.frames, pssKb: after.pss,
          pssDeltaKb: after.pss && before.pss ? after.pss - before.pss : null, output: output.join('\n'), ...(error && { error: error.message }) })
        if (!json && (repeat === 1 || error)) console.log(formatStep(results.at(-1)))
        before = after
        if (error) { failure = new Error(`step ${i + 1} failed${repeat > 1 ? ` in round ${r + 1}` : ''}: ${error.message}`); break }
      }
    }
  } catch (e) { failure = e }
  measuring = false
  if (tracer) {
    try { await stopTrace(tracer, trace) } catch (e) {
      failure = new Error(failure ? `${failure.message}; ${e.message}` : e.message)
      trace = null
    }
  }
  let comparison
  if (!failure) {
    const samples = samplesOf(rounds, steps)
    if (save) writeFileSync(save, JSON.stringify({ version: 1, package: pkg, repeat, steps: samples }, null, 1) + '\n')
    if (base) comparison = compare(base, samples)
    if (!json && repeat > 1 && !base) for (const [i, s] of samples.entries()) {
      console.log(`${i + 1} ${label(s.args)}  median of ${repeat}: `
        + Object.entries(METRICS).map(([m, { unit }]) => `${m} ${s.samples[m].length ? +median(s.samples[m]).toFixed(1) : '-'} ${unit}`).join(', '))
    }
    if (!json && comparison) console.log(comparison.map(formatComparison).join('\n'))
  }
  if (json) console.log(JSON.stringify({ package: pkg, ...(repeat > 1 ? { rounds } : { steps: rounds[0] ?? [] }), ...(comparison && { comparison }), ...(trace && { trace }) }))
  else if (trace) console.log(`trace: ${trace}`)
  if (failure && save) failure.message += `; ${save} was not written`
  if (failure) throw failure
  const worse = comparison?.flatMap((c) => c.metrics.filter((m) => m.verdict === 'regression').map((m) => `step ${c.step} ${m.name}`)) ?? []
  if (worse.length) throw new Error(`regression: ${worse.join(', ')}`)
}

// AudioFlinger column titles that span two whitespace-separated words.
const SPLIT_TITLES = new Set(['Port Id', 'Chn mask', 'G db', 'L dB', 'R dB', 'VS dB', 'PortVol dB', 'L Vol', 'R Vol'])
function columns(header) {
  const out = []
  for (const word of header.trim().replace('Client(pid/uid)', 'Client').split(/\s+/)) {
    if (out.length && SPLIT_TITLES.has(`${out.at(-1)} ${word}`)) out[out.length - 1] += ` ${word}`
    else out.push(word)
  }
  return out
}
// Rows omit Type for normal tracks, so columns are aligned on the Active yes/no cell.
function trackRow(line, cols) {
  // Android 17 prints the client as "pid/  uid".
  const words = line.trim().replace(/(\d+)\/\s+(\d+)/, '$1/$2').split(/\s+/)
  const active = words.findIndex((w) => w === 'yes' || w === 'no')
  const at = cols.indexOf('Active')
  if (active < 1 || at < 1) return null
  const cell = (name) => cols.includes(name) ? words[active + cols.indexOf(name) - at] : undefined
  // FrmCnt and Underruns can carry a status character glued to the number, like "960*".
  const num = (name) => { const v = parseInt(cell(name), 10); return Number.isFinite(v) ? v : null }
  const db = (name) => cell(name) === '-inf' ? -Infinity : (Number.isFinite(parseFloat(cell(name))) ? parseFloat(cell(name)) : null)
  const own = [db('L dB'), db('R dB')].filter((v) => v !== null)
  return { id: num('Id'), active: cell('Active') === 'yes', client: num('Client'), state: cell('S'),
    flags: cell('Flags'), rate: num('SRate'), frames: num('FrmCnt'), underruns: num('Underruns'),
    volume: { stream: num('ST'), gain: db('G db'), own: own.length ? Math.max(...own) : null, internal: cell('InternalMute') === 'true',
      port: db('PortVol dB'), portMuted: cell('PortMuted') === 'true' } }
}
// Some devices leave the stream volume out of "G db", so it is checked too: per thread, or per track from Android 17.
function hearing({ volume: v, ...row }, streams, masterMuted) {
  const streamDb = v.portMuted ? -Infinity : streams.get(v.stream) ?? v.port
  const finite = (db) => Number.isFinite(db) ? db : null
  const out = { ...row, gainDb: finite(v.gain), streamDb: finite(streamDb), muted: null, audible: null }
  if (v.gain === null && v.own === null && streamDb === null) return out
  out.muted = !row.active ? null : v.internal ? 'internal' : v.own === -Infinity ? 'track'
    : streamDb === -Infinity ? 'stream' : masterMuted ? 'master' : v.gain === -Infinity ? 'mixer' : null
  out.audible = row.active && !out.muted
  return out
}
const MUTED_BY = { internal: 'muted by the system', track: 'track volume 0', stream: 'stream muted or volume 0', master: 'master mute', mixer: 'mixer gain 0' }
function parseAudio(dump, pids) {
  const threads = []
  for (const block of dump.split(/^(?=\S.* thread 0x[0-9a-f]+, name )/m)) {
    const head = block.match(/^(\S+) thread 0x[0-9a-f]+, name (\S+), tid \d+, type \d+ \((\w+)\)/)
    if (!head) continue
    const field = (re) => block.match(re)?.[1]
    const header = block.split('\n').find((l) => /\bActive\b/.test(l) && /\bUnderruns\b/.test(l))
    const cols = header ? columns(header) : []
    const streams = new Map([...(field(/Stream volumes in dB: (.*)/) ?? '').matchAll(/(\d+):(-inf|-?[\d.]+)/g)]
      .map(([, st, db]) => [+st, db === '-inf' ? -Infinity : +db]))
    const masterMuted = field(/Master mute: (\w+)/) === 'on' || Number(field(/Master volume: ([\d.]+)/) ?? 1) === 0
    const tracks = [], history = new Map()
    let inLog = false
    for (const line of block.split('\n')) {
      if (/^\s*Local log:/.test(line)) { inLog = true; continue }
      if (!cols.length || line === header) continue
      const event = inLog && line.match(/^\s*(\d\d-\d\d \S+) (\S+)/)
      if (inLog && !event) continue
      const raw = trackRow(event ? line.slice(line.indexOf(')') + 1) : line, cols)
      if (!raw || raw.id === null || !pids.includes(raw.client)) continue
      const row = hearing(raw, streams, masterMuted)
      if (event) history.set(row.id, { ...row, time: event[1], event: event[2] })
      else tracks.push(row)
    }
    if (!tracks.length && !history.size) continue
    const mixer = block.match(/raw underrun counters: partial=(\d+) empty=(\d+)/)
    threads.push({ direction: head[1], name: head[2], type: head[3],
      output: field(/AudioStreamOut: \S+ flags \S+ \(([^)]*)\)/)?.replace(/AUDIO_OUTPUT_FLAG_/g, '') ?? '',
      standby: field(/Standby: (\w+)/) === 'yes', rate: Number(field(/Sample rate: (\d+)/)) || null,
      halFrames: Number(field(/HAL frame count: (\d+)/)) || null,
      delayedWrites: Number(field(/Delayed writes: (\d+)/) ?? 0),
      mixerUnderruns: mixer ? { partial: +mixer[1], empty: +mixer[2] } : null,
      tracks, history: [...history.values()] })
  }
  return threads
}
// A dropout is a run of consecutive reads in which a track's underrun frames rose; tracks opened after the first read count from 0.
function tallyUnderruns(seen, threads, first) {
  for (const th of threads) for (const t of th.tracks) {
    const key = `${th.name}/${t.id}`, start = first ? t.underruns : 0
    const was = seen.get(key) ?? { base: start, last: start, dropouts: 0, rising: false }
    const rising = t.underruns > was.last
    const now = { base: was.base, last: t.underruns, dropouts: was.dropouts + (rising && !was.rising ? 1 : 0), rising }
    seen.set(key, now)
    t.window = { underruns: t.underruns - now.base, dropouts: now.dropouts }
  }
  return threads
}
// Gaps closer together than one dump plus 250 ms count as one dropout.
async function watchAudio(read, seconds) {
  const seen = new Map(), end = Date.now() + seconds * 1000
  tallyUnderruns(seen, read(), true)
  for (;;) {
    await sleep(Math.min(250, Math.max(0, end - Date.now())))
    const threads = tallyUnderruns(seen, read(), false)
    if (Date.now() >= end) return threads
  }
}
function formatAudio(pkg, pids, threads, seconds) {
  const ms = (t) => t.rate && t.underruns ? ` (${(t.underruns / t.rate * 1000).toFixed(1)} ms)` : ''
  const heard = (t) => t.audible ? `, audible${t.streamDb ? ` (stream ${t.streamDb} dB)` : ''}` : t.muted ? `, muted (${MUTED_BY[t.muted]})` : ''
  const gained = (t) => !t.window ? '' : t.window.underruns
    ? `; in ${seconds} s: +${t.window.underruns} underrun frames${ms({ rate: t.rate, underruns: t.window.underruns })}, ${t.window.dropouts} ${t.window.dropouts === 1 ? 'dropout' : 'dropouts'}`
    : `; in ${seconds} s: no underruns`
  const track = (t) => `track ${t.id} ${t.active ? 'active' : 'idle'}${heard(t)}, ${t.rate} Hz, buffer ${t.frames} frames, flags ${t.flags}, underrun frames ${t.underruns}${ms(t)}${gained(t)}`
  const lines = [`${pkg} pid ${pids.join(',')}`]
  if (!threads.length) lines.push('no audio tracks from this process')
  for (const th of threads) {
    lines.push(`${th.name} ${th.type}${th.output ? ` (${th.output})` : ''} ${th.rate} Hz, HAL ${th.halFrames} frames${th.standby ? ', standby' : ''}`
      + `, delayed writes ${th.delayedWrites}${th.mixerUnderruns ? `, mixer underruns partial=${th.mixerUnderruns.partial} empty=${th.mixerUnderruns.empty}` : ''}`)
    for (const t of th.tracks) lines.push(`  ${track(t)}`)
    const glitched = th.history.filter((t) => t.underruns > 0 && !th.tracks.some((c) => c.id === t.id))
    if (th.history.length) lines.push(`  history: ${th.history.length} recent tracks, ${glitched.length} closed with underruns`)
    for (const t of glitched) lines.push(`    ${t.time} ${track(t)}`)
  }
  return lines.join('\n')
}

const PLAYBACK_STATES = ['NONE', 'STOPPED', 'PAUSED', 'PLAYING', 'FAST_FORWARDING', 'REWINDING', 'BUFFERING', 'ERROR',
  'CONNECTING', 'SKIPPING_TO_PREVIOUS', 'SKIPPING_TO_NEXT', 'SKIPPING_TO_QUEUE_ITEM']
// `now` is elapsedRealtime in ms, the clock PlaybackState's `updated` uses.
function parseMedia(dump, pkg, now) {
  const lines = dump.split('\n'), sessions = [], seen = new Set()
  const indent = (l) => l.match(/^\s*/)[0].length
  lines.forEach((line, i) => {
    if (!/^\s*ownerPid=/.test(lines[i + 1] ?? '')) return
    const block = []
    for (let j = i + 1; j < lines.length && lines[j].trim() && indent(lines[j]) > indent(line); j++) block.push(lines[j])
    const key = [line.trim(), ...block].join('\n')
    if (seen.has(key)) return
    seen.add(key)
    const field = (re) => block.map((l) => l.match(re)?.[1]).find((v) => v !== undefined)
    if (field(/^\s*package=(\S+)/) !== pkg) return
    const state = field(/^\s*state=PlaybackState \{(.*)\}/)
    const value = (k) => state?.match(new RegExp(`(?:^|, )${k}=([^,]*)`))?.[1]
    const code = Number(value('state')?.match(/(\d+)\)?$/)?.[1] ?? NaN)
    const num = (k) => { const v = Number(value(k) || NaN); return Number.isFinite(v) ? v : null }
    const position = num('position'), speed = num('speed'), updated = num('updated')
    const moving = [3, 4, 5].includes(code)
    // /proc/uptime has 10 ms steps, so an update just before the read can look like it is in the future.
    const ago = updated === null ? null : Math.max(0, now - updated)
    const known = position !== null && position >= 0 && ago !== null && (!moving || speed !== null)
    const header = line.trim(), at = header.indexOf(` ${pkg}/`)
    sessions.push({ tag: header.slice(0, at), active: field(/^\s*active=(\w+)/) === 'true',
      state: Number.isFinite(code) ? PLAYBACK_STATES[code] ?? String(code) : null,
      position: known ? position : null, speed, updated, ago,
      current: known ? Math.max(0, Math.round(position + (moving ? ago * speed : 0))) : null,
      metadata: field(/^\s*metadata: size=\d+, description=(.*)/) ?? null })
  })
  return sessions
}
function formatMedia(pkg, sessions) {
  if (!sessions.length) return `${pkg}: no media session`
  return sessions.map((s) => `${s.tag}${s.active ? '' : ' (inactive)'} ${s.state ?? 'no state'}`
    + (s.current === null ? '' : `, position ${s.current} ms (${s.position} ms reported ${s.ago} ms ago), speed ${s.speed}`)
    + (s.metadata && s.metadata !== 'null' ? `\n  ${s.metadata}` : '')).join('\n')
}

const nthFlag = (flags) => flags['--nth'] === undefined ? undefined : number(flags['--nth'], '--nth')
// Returns the line to print, or null.
async function act(cmd, args, flags, windows, ready = async () => {}) {
  const nth = nthFlag(flags)
  switch (cmd) {
    case 'tap':
    case 'longpress': {
      const p = await point(args.join(' '), nth, windows)
      await ready()
      if (cmd === 'tap') await inject({ cmd: 'tap', x: p.x, y: p.y }, 'tap', p.x, p.y)
      else await swipe(p.x, p.y, p.x, p.y, 800)
      return `${cmd === 'tap' ? 'tapped' : 'long-pressed'} ${p.line ?? `${p.x},${p.y}`}`
    }
    case 'slide': {
      arity(args, 2, Infinity, 'slide <query|@ref> <0..1>')
      const fraction = number(args.pop(), 'fraction', 0, false)
      if (fraction > 1) throw new Error('fraction must be <= 1')
      const node = await point(args.join(' '), nth, windows)
      if (!node.line || node.right <= node.left) throw new Error('slide requires an element with nonempty bounds')
      const pad = Math.min(24, (node.right - node.left) / 20)
      const from = Math.round(fraction < 0.5 ? node.right - pad : node.left + pad)
      const to = Math.round(node.left + pad + (node.right - node.left - 2 * pad) * fraction)
      await ready()
      await swipe(from, node.y, to, node.y, 700)
      return `slid to ${fraction} ${node.line}`
    }
    case 'drag': {
      arity(args, 2, 2, 'drag <from> <to> [--hold ms] [--ms ms]')
      const hold = number(flags['--hold'] ?? 600, '--hold'), ms = number(flags['--ms'] ?? 500, '--ms', 1)
      const from = await point(args[0], undefined, windows), to = await point(args[1], undefined, windows)
      await ready()
      await gesture([[[0, from.x, from.y], [hold, from.x, from.y], [hold + ms, to.x, to.y]]])
      return `dragged ${from.line ?? `${from.x},${from.y}`} to ${to.line ?? `${to.x},${to.y}`}`
    }
    case 'pinch': {
      arity(args, 2, Infinity, 'pinch <query|x,y|@ref> in|out [--ms ms]')
      const way = args.pop()
      if (way !== 'in' && way !== 'out') throw new Error('usage: adrive pinch <query|x,y|@ref> in|out [--ms ms]')
      const ms = number(flags['--ms'] ?? 500, '--ms', 1)
      const p = await point(args.join(' '), nth, windows)
      // Android ignores spans under about 27 mm, so the fingers use the longer side; near the screen edges the system bars take touches.
      const screen = screenSize()
      const [w, h] = p.line ? [p.right - p.left, p.bottom - p.top] : [screen.w, screen.h], tall = h > w
      const edge = (tall ? Math.min(p.y, screen.h - p.y) : Math.min(p.x, screen.w - p.x)) - 0.08 * Math.max(screen.w, screen.h)
      const far = Math.max(0, Math.min(0.45 * Math.max(w, h), edge)), [a, b] = [Math.round(far * 0.44), Math.round(far)]
      const [from, to] = way === 'out' ? [a, b] : [b, a]
      const at = (d) => tall ? [p.x, p.y + d] : [p.x + d, p.y]
      await ready()
      await gesture([[[0, ...at(-from)], [ms, ...at(-to)]], [[0, ...at(from)], [ms, ...at(to)]]])
      return `pinched ${way} ${p.line ?? `${p.x},${p.y}`}`
    }
    case 'type': {
      arity(args, 1, Infinity, 'type [--append|--keys] <text>')
      const text = args.join(' ')
      if (flags['--keys']) {
        if (flags['--append']) throw new Error('--keys always appends; drop --append')
        // Android input text only reliably supports printable ASCII key events.
        if (/[^\x20-\x7e]/.test(text)) throw new Error('type --keys supports printable ASCII only; drop --keys to set Unicode text')
        // Isolate every literal percent: Android converts %s to a space per invocation.
        const chunks = text.split(/(%)/).filter(Boolean)
        await ready()
        for (const chunk of chunks) shell('input', 'text', chunk.replace(/ /g, '%s'))
        return null
      }
      await ready()
      const r = await setText(text, !!flags['--append'])
      if (!r.password && r.text !== r.value) throw new Error(`the field shows ${JSON.stringify(r.text)}, not ${JSON.stringify(r.value)}`)
      return null
    }
    case 'swipe': {
      arity(args, 4, 5, 'swipe <x1> <y1> <x2> <y2> [ms]')
      const coords = args.slice(0, 4).map((v) => number(v, 'coordinate', -2147483648))
      const ms = number(args[4] ?? 300, 'duration', 1)
      await ready()
      await swipe(...coords, ms)
      return null
    }
    case 'scroll': {
      arity(args, 1, 1, 'scroll up|down|left|right')
      if (!['up', 'down', 'left', 'right'].includes(args[0])) throw new Error('scroll up|down|left|right')
      const { w, h } = screenSize()
      const [cx, cy, dx, dy] = [w / 2, h / 2, w * 0.3, h * 0.3].map(Math.round)
      const v = { down: [cx, cy + dy, cx, cy - dy], up: [cx, cy - dy, cx, cy + dy], right: [cx + dx, cy, cx - dx, cy], left: [cx - dx, cy, cx + dx, cy] }[args[0]]
      await ready()
      await swipe(...v, 300)
      return null
    }
    case 'key': {
      arity(args, 1, 1, 'key <name|KEYCODE|number>')
      const key = Object.hasOwn(KEYS, args[0]) ? KEYS[args[0]] : args[0]
      if (!/^KEYCODE_[A-Z0-9_]+$/.test(key)) number(key, 'keycode')
      await ready()
      await inject({ cmd: 'key', key: String(key) }, 'keyevent', key)
      return null
    }
    case 'reload': {
      arity(args, 0, 0, 'reload [--package pkg] [--port N]')
      const port = number(flags['--port'] ?? 8081, '--port', 1)
      if (port > 65535) throw new Error('--port must be <= 65535')
      const pkg = pkgArg(flags['--package'])
      await ready()
      return reload(pkg, port)
    }
  }
}

async function main([cmd, ...raw]) {
  const element = ['tap', 'longpress', 'slide', 'drag', 'pinch', 'wait', 'gone'].includes(cmd)
  const allowed = element ? { '--windows': false } : {}
  if (['tap', 'longpress', 'slide', 'pinch'].includes(cmd)) allowed['--nth'] = true
  if (cmd === 'drag') Object.assign(allowed, { '--hold': true, '--ms': true })
  if (cmd === 'pinch') allowed['--ms'] = true
  if (cmd === 'look') Object.assign(allowed, { '--windows': false, '--wait': true })
  if (cmd === 'ui') Object.assign(allowed, { '--all': false, '--windows': false, '--json': false, '--wait': true })
  if (['log', 'crash', 'perf', 'audio', 'media'].includes(cmd)) allowed['--package'] = true
  if (['audio', 'media'].includes(cmd)) allowed['--json'] = false
  if (cmd === 'log') allowed['--lines'] = true
  if (cmd === 'perf') allowed['--reset'] = false
  if (cmd === 'run') Object.assign(allowed, { '--package': true, '--trace': true, '--json': false, '--repeat': true, '--save': true, '--baseline': true, '--update-snapshots': false })
  if (ACTIONS.has(cmd)) Object.assign(allowed, { '--quiet': false, '--json': false })
  if (cmd === 'type') Object.assign(allowed, { '--append': false, '--keys': false })
  if (cmd === 'reload') Object.assign(allowed, { '--package': true, '--port': true })
  // Text is literal, including --nth; options go before an explicit --.
  const cut = raw.indexOf('--'), lead = raw.slice(0, Math.max(cut, 0))
  const { args, flags } = cmd !== 'type' ? options(raw, allowed)
    : cut >= 0 && lead.every((a) => Object.hasOwn(allowed, a)) ? { args: raw.slice(cut + 1), flags: options(lead, allowed).flags }
    : { args: raw, flags: {} }
  if (cmd === 'type' && cut < 0 && Object.hasOwn(allowed, raw[0])) throw new Error(`put type options before --: adrive type ${raw[0]} -- <text>`)
  if (ACTIONS.has(cmd)) {
    acting = cmd
    if (flags['--quiet'] && flags['--json']) throw new Error('--quiet and --json cannot be combined')
    if (flags['--quiet'] || measuring) {
      const line = await act(cmd, args, flags, !!flags['--windows'])
      return line && console.log(line)
    }
    const windows = !!flags['--windows']
    let before, start
    recent = null
    const line = await act(cmd, args, flags, windows, async () => {
      before = recent?.windows === windows ? recent.data : await dump(false, windows)
      start = Date.now()
    })
    // A reload returns once the JS restarted; the new screen can take a second to render.
    const d = screenDiff(before, await settle(windows, cmd === 'reload' ? Date.now() : start, cmd === 'reload' ? RENDER_MS : 0))
    if (flags['--json']) return console.log(JSON.stringify({ ...(line && { done: line }), ...d }))
    if (line) console.log(line)
    return console.log(formatDiff(d))
  }
  const windows = !!flags['--windows']
  switch (cmd) {
    case 'ui': {
      arity(args, 0, 0, 'ui [--all] [--windows] [--json] [--wait <query>]')
      const { data, error } = await read(flags['--wait'], !!flags['--all'], windows)
      if (flags['--json']) console.log(JSON.stringify(data))
      else if (!data.windows.length && !error) throw new Error('no accessible window; is the screen on and unlocked?')
      else for (const w of data.windows) {
        console.log(`package=${w.package} window=${w.id} type=${w.type} layer=${w.layer}`)
        for (const n of w.nodes) console.log(formatNode(n))
      }
      if (error) throw error
      return
    }
    case 'look': {
      arity(args, 0, 0, 'look [--windows] [--wait <query>]')
      const { data, error } = await read(flags['--wait'], false, windows)
      const refs = await look(windows, data)
      if (!refs.length && !error) throw new Error('no actionable elements; is the screen on and unlocked? try `adrive ui`')
      if (refs.length) console.log(refs.map(formatRef).join('\n'))
      if (error) throw error
      return
    }
    case 'wait':
    case 'gone':
      arity(args, 1, 2, `${cmd} <query> [seconds]`)
      return waitFor(required(args[0], 'query'), number(args[1] ?? 10, 'seconds', 0.001, false), cmd === 'wait', windows)
    case 'shot': {
      arity(args, 0, 1, 'shot [file.png]')
      const file = args[0] ?? join(tmpdir(), 'adrive.png')
      writeFileSync(file, adb(['exec-out', 'screencap', '-p'], { binary: true }))
      return console.log(file)
    }
    case 'launch':
    case 'stop':
    case 'clear': {
      arity(args, 1, 1, `${cmd} <package>`)
      const pkg = packageName(args[0])
      if (cmd === 'launch') return shell('monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', 1)
      if (cmd === 'stop') return shell('am', 'force-stop', pkg)
      return shell('pm', 'clear', pkg)
    }
    case 'current':
      arity(args, 0, 0, 'current')
      return console.log(foreground())
    case 'log': {
      arity(args, 0, 1, 'log [regex] [--package pkg] [--lines N]')
      const lines = number(flags['--lines'] ?? 200, '--lines', 1)
      if (args[0]) new RegExp(args[0], 'i')
      return console.log(log(pkgArg(flags['--package']), args[0], lines))
    }
    case 'log-clear':
      arity(args, 0, 0, 'log-clear')
      return adb(['logcat', '-c'])
    case 'crash':
    case 'perf': {
      arity(args, 0, 0, `${cmd} [--package pkg]${cmd === 'perf' ? ' [--reset]' : ''}`)
      const pkg = pkgArg(flags['--package'])
      if (cmd === 'crash') return console.log(crash(pkg))
      if (flags['--reset']) return shell('dumpsys', 'gfxinfo', pkg, 'reset')
      return console.log(perf(pkg))
    }
    case 'audio': {
      arity(args, 0, 1, 'audio [seconds] [--package pkg] [--json]')
      const seconds = args[0] === undefined ? undefined : number(args[0], 'seconds', 1, false)
      const pkg = pkgArg(flags['--package'])
      const pids = sh(`pidof ${quote(pkg)}; true`).trim().split(/\s+/).filter((p) => /^\d+$/.test(p)).map(Number)
      if (!pids.length) throw new Error(`${pkg} is not running`)
      const read = () => parseAudio(shell('dumpsys', 'media.audio_flinger'), pids)
      const threads = seconds ? await watchAudio(read, seconds) : read()
      if (flags['--json']) return console.log(JSON.stringify({ package: pkg, pids, ...(seconds && { seconds }), threads }))
      return console.log(formatAudio(pkg, pids, threads, seconds))
    }
    case 'media': {
      arity(args, 0, 0, 'media [--package pkg] [--json]')
      const pkg = pkgArg(flags['--package'])
      const out = sh('dumpsys media_session; echo; cat /proc/uptime')
      const now = Math.round(Number(out.trim().split('\n').at(-1).split(' ')[0]) * 1000)
      if (!Number.isFinite(now)) throw new Error('could not read the device uptime')
      const sessions = parseMedia(out, pkg, now)
      if (flags['--json']) return console.log(JSON.stringify({ package: pkg, now, sessions }))
      return console.log(formatMedia(pkg, sessions))
    }
    case 'run': {
      arity(args, 1, 1, 'run <steps.json|-> [--package pkg] [--trace file] [--json] [--repeat N] [--save file] [--baseline file] [--update-snapshots]')
      const steps = parseSteps(readFileSync(args[0] === '-' ? 0 : args[0], 'utf8'))
      const repeat = number(flags['--repeat'] ?? 1, '--repeat', 1)
      const snapshots = args[0] === '-' ? 'snapshots' : join(dirname(args[0]), 'snapshots')
      return runSteps(steps, pkgArg(flags['--package']), flags['--trace'], !!flags['--json'],
        { repeat, save: flags['--save'], baseline: flags['--baseline'], snapshots, update: !!flags['--update-snapshots'] })
    }
    case 'open':
      arity(args, 1, 1, 'open <url>')
      return shell('am', 'start', '-a', 'android.intent.action.VIEW', '-d', required(args[0], 'url'))
    case 'daemon': {
      arity(args, 1, 1, 'daemon status|stop')
      if (!['status', 'stop'].includes(args[0])) throw new Error('usage: adrive daemon status|stop')
      const port = forwardedPort(false)
      const reply = port && await ask(port, { cmd: args[0] })
      if (port && args[0] === 'stop') adb(['forward', '--remove', `tcp:${port}`])
      try { helperHash() } catch (e) { console.log(e.message) }
      if (!reply?.ok) return console.log('not running')
      return console.log(args[0] === 'stop' ? 'stopped' : `running (pid ${reply.pid}, exits after ${reply.idleSeconds} s idle)`)
    }
    case 'mcp':
      arity(args, 0, 0, 'mcp')
      return (await import('./mcp.mjs')).serve()
    case 'skill': {
      arity(args, 1, 1, 'skill install')
      if (args[0] !== 'install') throw new Error('usage: adrive skill install')
      const dest = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills/adrive')
      mkdirSync(dest, { recursive: true })
      writeFileSync(join(dest, 'SKILL.md'), readFileSync(join(here, 'skill/SKILL.md')))
      return console.log(`installed ${join(dest, 'SKILL.md')}`)
    }
    case 'version':
    case '--version':
      arity(args, 0, 0, 'version')
      console.log(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version)
      try { return console.log(`helper sha256 ${createHash('sha256').update(readFileSync(localDex)).digest('hex')}`) } catch { return console.log('helper not built') }
    case undefined:
    case 'help':
    case '--help':
      return console.log(USAGE)
    default:
      throw new Error(`unknown command ${cmd}; run adrive help`)
  }
}

export { main, adb, quote, formatNode, parseAudio, tallyUnderruns, parseMedia, parseSteps, runSteps, pkgArg, compare, readPng, writePng }
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(String(e.message).trim())
    process.exitCode = 1
  })
}
