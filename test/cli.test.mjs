import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { quote, compare, tallyUnderruns, readPng, writePng, parseSteps } from '../adrive.mjs'

const dir = mkdtempSync(join(tmpdir(), 'adrive-test-'))
after(() => rmSync(dir, { recursive: true, force: true }))
mkdirSync(join(dir, 'helper/build'), { recursive: true })
for (const file of ['adrive.mjs', 'mcp.mjs']) copyFileSync(new URL(`../${file}`, import.meta.url), join(dir, file))
writeFileSync(join(dir, 'package.json'), '{"version":"0.0.0"}')
const fixtureDex = 'fixture adrive-protocol-4\0'
writeFileSync(join(dir, 'helper/build/classes.dex'), fixtureDex)
const callsFile = join(dir, 'calls.jsonl')
const bin = join(dir, 'adb')
writeFileSync(bin, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALLS, JSON.stringify(args)+'\\n');
const cmd = args[1] || '';
if (cmd.includes('--serve')) process.stdout.write(process.env.SERVE_PID || '');
else if (cmd.includes('app_process') && process.env.BUSY) {
  if (process.env.BUSY === 'stdout') { process.stdout.write('adrive helper failed: UiAutomationService x already registered!'); process.exit(0); }
  process.stderr.write('adrive helper failed (Android 15): java.lang.IllegalStateException: UiAutomationService x already registered!');
  process.exit(2);
}
else if (cmd.startsWith('ps -A')) process.stdout.write(process.env.PS || '');
else if (cmd.includes('--gesture')) process.stdout.write(process.env.GESTURE ?? '{"ok":true}');
else if (cmd.includes('--set-text')) {
  const text = Buffer.from(cmd.match(/--set-text (\\S+)/)[1], 'base64').toString();
  process.stdout.write(process.env.SET_TEXT ?? JSON.stringify({ ok: true, value: text, text, password: false }));
}
else if (cmd.includes('app_process')) {
  const n = Number(fs.existsSync(process.env.CALLS + '.d') ? fs.readFileSync(process.env.CALLS + '.d', 'utf8') : 0);
  fs.writeFileSync(process.env.CALLS + '.d', String(n + 1));
  if (String(n) === process.env.SEGV) { process.stderr.write('Segmentation fault'); process.exit(139); }
  process.stdout.write(process.env['DUMP' + n] ?? process.env.DUMP);
}
else if (args[0] === 'get-serialno') process.stdout.write((process.env.SERIALNO || 'device-1') + '\\n');
else if (cmd.startsWith('kill -0') && process.env.ALIVE_ONCE) {
  if (!fs.existsSync(process.env.CALLS + '.alive')) { fs.writeFileSync(process.env.CALLS + '.alive', ''); process.stdout.write('up'); }
}
else if (cmd.startsWith('kill -0')) process.stdout.write(process.env.ALIVE || '');
else if (cmd.startsWith('perfetto ')) process.stdout.write('777\\n');
else if (args[0] === 'pull') fs.writeFileSync(args[2], process.env.PULL ?? 'trace');
else if (args[0] === 'exec-out') process.stdout.write(fs.readFileSync(process.env.SCREENCAP));
else if (args[0] === 'forward' && args[1] === '--list') process.stdout.write(process.env.FORWARD || '');
else if (cmd.includes('md5sum')) process.stdout.write('f16d05ec6b29228d2c61adb1e9263f78  file');
else if (cmd === "'dumpsys' 'window'") process.stdout.write(process.env.FOCUS);
else if (cmd.startsWith('logcat -d -v brief')) {
  const n = Number(fs.existsSync(process.env.CALLS + '.js') ? fs.readFileSync(process.env.CALLS + '.js', 'utf8') : 0);
  fs.writeFileSync(process.env.CALLS + '.js', String(n + 1));
  process.stdout.write(process.env['JSLOG' + n] ?? process.env.JSLOG ?? '');
}
else if (cmd.startsWith('pidof ')) process.stdout.write('1234');
else if (cmd === 'date +%s') process.stdout.write('1700000000\\n');
else if (cmd === 'dumpsys window displays') process.stdout.write(process.env.DISPLAYS || '');
else if (cmd === 'wm size') process.stdout.write(process.env.WM_SIZE || '');
else if (cmd === 'dumpsys media_session; echo; cat /proc/uptime') process.stdout.write((process.env.MEDIA || '') + '\\n1000.50 900.00\\n');
else if (cmd === "'dumpsys' 'media.audio_flinger'") {
  const n = Number(fs.existsSync(process.env.CALLS + '.a') ? fs.readFileSync(process.env.CALLS + '.a', 'utf8') : 0);
  fs.writeFileSync(process.env.CALLS + '.a', String(n + 1));
  process.stdout.write(process.env['AUDIO' + n] ?? process.env.AUDIO ?? '');
}
else if (cmd.startsWith('p=$(pidof')) {
  const n = Number(fs.existsSync(process.env.CALLS + '.n') ? fs.readFileSync(process.env.CALLS + '.n', 'utf8') : 0);
  fs.writeFileSync(process.env.CALLS + '.n', String(n + 1));
  if (String(n) === process.env.FAIL_SAMPLE) process.exit(1);
  process.stdout.write(process.env['SAMPLE' + n] ?? process.env.SAMPLE ?? 'pid ');
}
else if (args[0] === 'logcat') process.stdout.write(process.env.LOGS || 'foo.bar match\\nother\\n');
`, { mode: 0o755 })
const node = (fields = {}) => ({ class: 'android.widget.Button', text: 'Delete', desc: '', id: '',
  x: 100, y: 200, left: 50, top: 150, right: 150, bottom: 250, clickable: true, enabled: true, ...fields })
const window = (nodes, id = 1) => ({ id, type: 1, layer: 0, package: 'com.example', nodes })
const environment = (extra) => ({ ...process.env, PATH: `${dir}:${process.env.PATH}`, CALLS: callsFile,
  DUMP: JSON.stringify({ version: 1, windows: [window([node()])] }),
  FOCUS: 'mCurrentFocus=Window{a u0 com.example/.MainActivity}', ADRIVE_NO_DAEMON: '1', XDG_CACHE_HOME: join(dir, 'cache'), ...extra })
const recorded = () => readFileSync(callsFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
function run(args, extra = {}, timeout = 5000) {
  writeFileSync(callsFile, '')
  rmSync(`${callsFile}.n`, { force: true })
  rmSync(`${callsFile}.d`, { force: true })
  rmSync(`${callsFile}.alive`, { force: true })
  rmSync(`${callsFile}.js`, { force: true })
  rmSync(`${callsFile}.a`, { force: true })
  const result = spawnSync(process.execPath, [join(dir, 'adrive.mjs'), ...args], {
    encoding: 'utf8', timeout, env: environment(extra) })
  return { ...result, calls: recorded() }
}
// The daemon tests answer from this process, so the CLI must not block it.
function runWithDaemon(args, port, extra = {}) {
  writeFileSync(callsFile, '')
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(dir, 'adrive.mjs'), ...args], { env: environment({
      ADRIVE_NO_DAEMON: '', ANDROID_SERIAL: 'device-1',
      FORWARD: port ? `other tcp:1 localabstract:adrive\ndevice-1 tcp:${port} localabstract:adrive\n` : '', ...extra }) })
    let stdout = '', stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('close', (status) => resolve({ status, stdout, stderr, calls: recorded() }))
  })
}
// Each connection gets the next reply; null closes without answering, like adb with no helper listening.
async function fakeDaemon(...replies) {
  const requests = []
  const server = createServer((socket) => {
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      data += chunk
      if (!data.endsWith('\n')) return
      requests.push(JSON.parse(data))
      const reply = replies.length > 1 ? replies.shift() : replies[0]
      socket.end(reply === null ? '' : typeof reply === 'string' ? reply : `${JSON.stringify(reply)}\n`)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, requests, close: () => new Promise((resolve) => server.close(resolve)) }
}
function ok(result) { assert.equal(result.status, 0, result.stderr); return result }
const shellCommand = (...args) => ['shell', args.map(quote).join(' ')]
const isInput = (c) => c[0] === 'shell' && c[1].startsWith("'input'")
const typed = (result) => result.calls.map((c) => c[1]?.match(/--set-text (\S+)( --append)?/)).filter(Boolean)
  .map((m) => Buffer.from(m[1], 'base64').toString() + (m[2] ? ' [append]' : ''))

const gestures = (result) => result.calls.map((c) => c[1]?.match(/--gesture (\S+)/)).filter(Boolean)
  .map((m) => JSON.parse(Buffer.from(m[1], 'base64').toString()))
test('drag holds then moves one finger, and pinch moves two fingers apart or together', () => {
  const DUMP = JSON.stringify({ version: 1, windows: [window([node({ text: 'Row 1', x: 100, y: 200 }),
    node({ text: 'Row 3', x: 100, y: 600 }), node({ class: 'android.widget.ImageView', text: 'Map', x: 500, y: 1000, left: 0, right: 1000 })])] })
  const drag = ok(run(['drag', '--quiet', 'Row 1', 'Row 3'], { DUMP }))
  assert.match(drag.stdout, /^dragged Button text="Row 1" .* to Button text="Row 3"/)
  assert.deepEqual(gestures(drag), [[[[0, 100, 200], [600, 100, 200], [1100, 100, 600]]]])
  const plain = ok(run(['drag', '--quiet', '--hold', '0', '--ms', '200', '--', '10,20', 'Row 3'], { DUMP }))
  assert.deepEqual(gestures(plain), [[[[0, 10, 20], [0, 10, 20], [200, 100, 600]]]])
  const out = ok(run(['pinch', '--quiet', 'Map', 'out'], { DUMP, DISPLAYS: 'cur=1080x2400' }))
  assert.match(out.stdout, /^pinched out ImageView text="Map"/)
  assert.deepEqual(gestures(out), [[[[0, 364, 1000], [500, 192, 1000]], [[0, 636, 1000], [500, 808, 1000]]]])
  const zoomOut = ok(run(['pinch', '--quiet', '--ms', '300', '--', '540,300', 'in'], { DUMP, DISPLAYS: 'cur=1080x2400' }))
  assert.deepEqual(gestures(zoomOut), [[[[0, 540, 192], [300, 540, 252]], [[0, 540, 408], [300, 540, 348]]]])
  const fullScreen = JSON.stringify({ version: 1, windows: [window([node({ text: 'Map', x: 540, y: 1200, left: 0, top: 0, right: 1080, bottom: 2400 })])] })
  const edges = gestures(ok(run(['pinch', '--quiet', 'Map', 'in'], { DUMP: fullScreen, DISPLAYS: 'cur=1080x2400' })))[0].flat().map((f) => f[2])
  assert.ok(Math.min(...edges) >= 192 && Math.max(...edges) <= 2208, String(edges))
  const refused = run(['drag', '--quiet', 'Row 1', 'Row 3'], { DUMP, GESTURE: '{"ok":false}' })
  assert.match(refused.stderr, /Android refused the gesture before it started/)
  assert.equal(gestures(refused).length, 1)
  const missing = run(['drag', '--quiet', 'Row 1', 'Nope'], { DUMP })
  assert.match(missing.stderr, /no element matches "Nope"/)
  assert.equal(gestures(missing).length, 0)
})
test('a gesture goes through the daemon, which is never asked twice', async () => {
  const data = { version: 1, windows: [window([node({ text: 'Row 1', x: 100, y: 200 })])], seq: 3 }
  const daemon = await fakeDaemon(data, { ok: true })
  try {
    const drag = await runWithDaemon(['drag', '--quiet', 'Row 1', '300,900', '--hold', '100'], daemon.port)
    assert.equal(drag.status, 0, drag.stderr)
    assert.deepEqual(daemon.requests.at(-1), { hash: fixtureHash, protocol: 4, cmd: 'gesture', ms: 600,
      pointers: [[[0, 100, 200], [100, 100, 200], [600, 300, 900]]] })
    assert.equal(gestures(drag).length, 0)
  } finally { await daemon.close() }
  const lost = await fakeDaemon({ ...{ version: 1, windows: [window([node({ text: 'Row 1' })])], seq: 3 } }, '{"accepted":true}\n')
  try {
    const drag = await runWithDaemon(['drag', '--quiet', 'Row 1', '300,900'], lost.port)
    assert.equal(drag.status, 1)
    assert.match(drag.stderr, /stopped during drag, which may have happened/)
    assert.equal(gestures(drag).length, 0)
  } finally { await lost.close() }
})
test('bad actions fail before invoking adb', () => {
  for (const args of [ ['tap'], ['tap', ''], ['longpress'], ['slide', '0.5'],
    ['tap', 'Delete', '--nth', '-1'], ['tap', 'Delete', '--nth'], ['tap', 'Delete', '--nth', '1.5'],
    ['key', '66; echo injected'], ['swipe', '0', '0', '1', '1', '300; echo injected'],
    ['swipe', '0', 'NaN', '1', '1'], ['launch'], ['stop'], ['clear'],
    ['clear', 'com.example; echo injected'], ['launch', 'com.example', 'extra'],
    ['wait', 'Delete', 'Infinity'], ['gone', 'Delete', '-1'], ['open'], ['log', '--lines', '0'],
    ['log', '--package', 'com.example; echo injected'], ['log', '['], ['wat'],
    ['drag', 'Delete'], ['drag', 'a', 'b', 'c'], ['drag', 'a', 'b', '--hold', '-1'], ['drag', 'a', 'b', '--ms', '0'],
    ['pinch', 'Delete'], ['pinch', 'Delete', 'sideways'], ['pinch', 'Delete', 'out', '--ms', 'x'] ]) {
    const result = run(args)
    assert.equal(result.status, 1, JSON.stringify(args))
    assert.deepEqual(result.calls, [], JSON.stringify(args))
  }
})
test('UI text never becomes coordinates, IDs, or clickable metadata', () => {
  const text = 'Email @12,34 clickable id=spoof\n"quoted"\\tail'
  const dump = { version: 1, windows: [window([node({ text, clickable: false }), node({ text: 'Other', x: 300 })])] }
  const result = ok(run(['tap', text], { DUMP: JSON.stringify(dump) }))
  assert.deepEqual(result.calls.filter(isInput).at(-1), shellCommand('input', 'tap', 100, 200))
  assert.equal(run(['tap', 'spoof'], { DUMP: JSON.stringify({ version: 1, windows: [window([node({ text: 'Other', desc: 'metadata id=fake' })])] }) }).status, 1)
})
test('signed centers and exact multiline queries survive JSON', () => {
  const result = ok(run(['tap', 'first\nsecond'], { DUMP: JSON.stringify({ version: 1, windows: [window([node({ text: 'first\nsecond', x: -10 })])] }) }))
  assert.deepEqual(result.calls.filter(isInput).at(-1), shellCommand('input', 'tap', -10, 200))
})
test('JSON output preserves windows and values; --windows reaches helper', () => {
  const data = { version: 1, windows: [window([node({ text: 'a\nb' })], 2), window([node()], 1)] }
  const result = ok(run(['ui', '--json', '--windows', '--all'], { DUMP: JSON.stringify(data) }))
  assert.deepEqual(JSON.parse(result.stdout), data)
  assert.match(result.calls.at(-1)[1], /Dump --all --windows$/)
  const tap = ok(run(['tap', 'Delete', '--windows', '--nth', '1'], { DUMP: JSON.stringify({ version: 1, windows: [window([node({ x: 10, clickable: false })], 2), window([node({ x: 20 })], 1)] }) }))
  assert.deepEqual(tap.calls.filter(isInput).at(-1), shellCommand('input', 'tap', 20, 200))
})
test('literal --nth and %s are typed without option or Android substitution', () => {
  assert.deepEqual(ok(run(['type', '--keys', '--', '--nth', '2'])).calls.filter(isInput), [shellCommand('input', 'text', '--nth%s2')])
  const result = ok(run(['type', '--keys', '--', 'a %s %%s']))
  assert.deepEqual(result.calls.filter(isInput), ['a%s', '%', 's%s', '%', '%', 's'].map(v => shellCommand('input', 'text', v)))
  assert.match(run(['type', '--keys', '--', '한글']).stderr, /--keys supports printable ASCII only/)
  assert.match(run(['type', '--keys', '--append', '--', 'x']).stderr, /--keys always appends/)
})
test('shell quoting round trips punctuation without interpretation', () => {
  const value = "a'b; echo INJECTED $(echo bad) `echo bad` %s &"
  const decoded = spawnSync('/bin/sh', ['-c', `printf '%s' ${quote(value)}`], { encoding: 'utf8' })
  assert.equal(decoded.status, 0)
  assert.equal(decoded.stdout, value)
  assert.deepEqual(ok(run(['open', value])).calls, [shellCommand('am', 'start', '-a', 'android.intent.action.VIEW', '-d', value)])
})
test('dotted regex uses focused app; explicit package avoids focus lookup', () => {
  const result = ok(run(['log', 'foo.bar']))
  assert.equal(result.stdout.trim(), 'foo.bar match')
  assert.ok(result.calls.some(c => c[1] === "pidof 'com.example'; true"))
  const explicit = ok(run(['log', 'foo.bar', '--package', 'org.other']))
  assert.ok(!explicit.calls.some(c => c[1]?.includes("'window'")))
  const missing = run(['log'], { FOCUS: 'mCurrentFocus=null' })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /no focused app/)
})
test('crashes match exact process or colon subprocess, never package prefixes', () => {
  const crash = pkg => `11-11 10:00:00.000  1000  1000 E AndroidRuntime: FATAL EXCEPTION: main\n11-11 10:00:00.000  1000  1000 E AndroidRuntime: Process: ${pkg}, PID: 1000\n`
  const wrong = ok(run(['crash', '--package', 'com.example'], { LOGS: crash('com.example.other') }))
  assert.match(wrong.stdout, /no Java crash/)
  const right = ok(run(['crash', '--package', 'com.example'], { LOGS: crash('com.example:worker') + crash('com.example.other') }))
  assert.match(right.stdout, /Process: com.example:worker/)
  assert.doesNotMatch(right.stdout, /com.example.other/)
  assert.deepEqual(right.calls[0], ['logcat', '-d', '-b', 'crash', '-v', 'threadtime'])
})
test('literal target after -- and malformed helper output', () => {
  ok(run(['tap', '--', '--nth'], { DUMP: JSON.stringify({ version: 1, windows: [window([node({ text: '--nth' })])] }) }))
  const result = run(['ui'], { DUMP: 'broken' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /invalid helper JSON/)
})

test('CLI entry point also runs through a symlink', () => {
  const link = join(dir, 'adrive')
  symlinkSync(join(dir, 'adrive.mjs'), link)
  const result = spawnSync(process.execPath, [link, 'help'], { encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /drive any Android app/)
})

test('audio reports only the app\'s tracks, live and closed with underruns', () => {
  const header = '    Type     Id Active Client Session Port Id S  Flags   Format Chn mask  SRate ST Usg CT  G db  L dB  R dB  VS dB   Server FrmCnt  FrmRdy F Underruns  Flushed'
  const row = (id, active, client, under) => `${id}  ${active}  ${client}  3753  339 P  0x400 00000005 00000003  44100  3   1  2  -inf  0  0  0  0195FB40  3848  1928 A  ${under}  0`
  const AUDIO = ['Output thread 0xb4, name AudioOut_15, tid 1645, type 0 (MIXER):', '  Standby: no', '  Sample rate: 48000 Hz',
    '  AudioStreamOut: 0xb4 flags 0x8 (AUDIO_OUTPUT_FLAG_DEEP_BUFFER)', '  Normal mixer raw underrun counters: partial=1 empty=2',
    '  2 Tracks of which 1 are active', header, '            ' + row(317, 'yes', 1234, 0), '            ' + row(318, 'no', 999, 50),
    '  Local log:', '   11-13 08:25:37.718 removeTrack_l (0xb4)  ' + row(454, 'no', 1234, 2530),
    '   11-13 08:25:38.000 removeTrack_l (0xb4)  ' + row(455, 'no', 1234, 0),
    'Output thread 0xb5, name AudioOut_1D, tid 1650, type 0 (MIXER):', header, '            ' + row(319, 'no', 999, 7)].join('\n')
  const json = JSON.parse(ok(run(['audio', '--package', 'com.example', '--json'], { AUDIO })).stdout)
  assert.equal(json.threads.length, 1)
  const [thread] = json.threads
  assert.equal(thread.output, 'DEEP_BUFFER')
  assert.deepEqual(thread.mixerUnderruns, { partial: 1, empty: 2 })
  assert.deepEqual(thread.tracks.map(t => [t.id, t.active, t.underruns]), [[317, true, 0]])
  assert.deepEqual(thread.history.map(t => [t.id, t.underruns]), [[454, 2530], [455, 0]])
  const text = ok(run(['audio', '--package', 'com.example'], { AUDIO })).stdout
  assert.match(text, /08:25:37.718 track 454 .*underrun frames 2530 \(57.4 ms\)/)
  assert.doesNotMatch(text, /track 455|track 318/)
})

const TRACKS = '    Type     Id Active Client Session Port Id S  Flags   Format Chn mask  SRate ST Usg CT  G db  L dB  R dB  VS dB   Server FrmCnt  FrmRdy F Underruns  Flushed BitPerfect InternalMute   Latency'
const trackLine = (id, { active = 'yes', type = '', st = '3', gain = '0', own = '0', under = '0', internal = 'false' } = {}) =>
  `      ${type} ${id}  ${active}  1234  3753  339 A  0x000 00000001 00000003  48000  ${st}   1  2  ${gain}  ${own}  ${own}  0  0195FB40  3848  1928 f  ${under}  0  false  ${internal}  45.37 k`
const mixer = (header, rows, head = []) => ['Output thread 0xb4, name AudioOut_15, tid 1645, type 0 (MIXER):', '  Standby: no', '  Sample rate: 48000 Hz',
  ...head, `  ${rows.length} Tracks of which ${rows.length} are active`, header, ...rows].join('\n')
const VOLUMES = ['  Master volume: 1.000000', '  Master mute: off', '  Stream volumes in dB: 0:-4, 3:-34, 5:-inf']

test('audio marks the track that is heard and says why another is muted', () => {
  const AUDIO = mixer(TRACKS, [trackLine(1), trackLine(2, { type: 'F1 S', gain: '-inf', own: '-inf' }), trackLine(3, { st: '5' }),
    trackLine(4, { gain: '-inf' }), trackLine(5, { internal: 'true' }), trackLine(6, { active: 'no', gain: '-inf' }), trackLine(7, { under: '960*' })], VOLUMES)
  const { threads: [{ tracks }] } = JSON.parse(ok(run(['audio', '--package', 'com.example', '--json'], { AUDIO })).stdout)
  assert.deepEqual(tracks.map((t) => [t.id, t.audible, t.muted, t.gainDb, t.streamDb]), [[1, true, null, 0, -34], [2, false, 'track', null, -34],
    [3, false, 'stream', 0, null], [4, false, 'mixer', null, -34], [5, false, 'internal', 0, -34], [6, false, null, null, -34], [7, true, null, 0, -34]])
  assert.equal(tracks[6].underruns, 960)
  const text = ok(run(['audio', '--package', 'com.example'], { AUDIO })).stdout
  assert.match(text, /track 1 active, audible \(stream -34 dB\), 48000 Hz/)
  assert.match(text, /track 2 active, muted \(track volume 0\)/)
  assert.match(text, /track 3 active, muted \(stream muted or volume 0\)/)
  assert.match(text, /track 4 active, muted \(mixer gain 0\)/)
  assert.match(text, /track 5 active, muted \(muted by the system\)/)
  assert.match(text, /track 6 idle, 48000 Hz/)
  assert.match(text, /track 7 .*underrun frames 960 \(20.0 ms\)/)
  const master = JSON.parse(ok(run(['audio', '--package', 'com.example', '--json'], { AUDIO: mixer(TRACKS, [trackLine(1)], ['  Master mute: on']) })).stdout)
  assert.deepEqual(master.threads[0].tracks.map((t) => [t.audible, t.muted]), [[false, 'master']])
})

test('audio reads the Android 17 table, with the client as pid/uid and a port volume per track', () => {
  const header = '    Type     Id Active Client(pid/uid) Session Port Id S  Flags   Format Chn mask  SRate ST Usg CT  G db  L dB  R dB  VS dB  PortVol dB  PortMuted   Server FrmCnt  FrmRdy F Underruns  Flushed BitPerfect InternalMute   Latency'
  const row = (id, own, port, muted, under) => `             ${id}    yes    1234/  10234       9      15 A  0x001 00000001 00000003  48000  3   1  2   -33     ${own}     ${own}     0          ${port}      ${muted} 0008BDC0   4800    3712 A    ${under}        0      false        false  167.59 t`
  const AUDIO = mixer(header, [row(55, '0', '-33', 'false', '116044'), row(56, '-inf', '-33', 'false', '0'), row(57, '0', '-33', 'true', '0'), row(58, '0', '-inf', 'false', '0')])
  const { threads: [{ tracks }] } = JSON.parse(ok(run(['audio', '--package', 'com.example', '--json'], { AUDIO })).stdout)
  assert.deepEqual(tracks.map((t) => [t.id, t.client, t.underruns, t.audible, t.muted, t.streamDb]),
    [[55, 1234, 116044, true, null, -33], [56, 1234, 0, false, 'track', -33], [57, 1234, 0, false, 'stream', null], [58, 1234, 0, false, 'stream', null]])
})

test('audio falls back to the track\'s own volume, and says nothing without volume columns', () => {
  const noGain = '    Type     Id Active Client Session Port Id S  Flags   Format Chn mask  SRate ST Usg CT  L dB  R dB  VS dB   Server FrmCnt  FrmRdy F Underruns  Flushed'
  const row = (id, own) => `      ${id}  yes  1234  3753  339 A  0x000 00000001 00000003  48000  3   1  2  ${own}  ${own}  0  0195FB40  3848  1928 f  0  0`
  const own = JSON.parse(ok(run(['audio', '--package', 'com.example', '--json'], { AUDIO: mixer(noGain, [row(1, '0'), row(2, '-inf')]) })).stdout)
  assert.deepEqual(own.threads[0].tracks.map((t) => [t.audible, t.muted, t.gainDb]), [[true, null, null], [false, 'track', null]])
  const bare = '    Type     Id Active Client Session Port Id S  Flags   Format Chn mask  SRate ST Usg CT   Server FrmCnt  FrmRdy F Underruns  Flushed'
  const AUDIO = mixer(bare, ['      1  yes  1234  3753  339 A  0x000 00000001 00000003  48000  3   1  2  0195FB40  3848  1928 f  0  0'])
  const none = JSON.parse(ok(run(['audio', '--package', 'com.example', '--json'], { AUDIO })).stdout)
  assert.deepEqual(none.threads[0].tracks.map((t) => [t.audible, t.muted, t.gainDb]), [[null, null, null]])
  assert.match(ok(run(['audio', '--package', 'com.example'], { AUDIO })).stdout, /track 1 active, 48000 Hz/)
})

test('audio with seconds reports what each track gained in that time', () => {
  const env = { AUDIO0: mixer(TRACKS, [trackLine(1, { under: '100' }), trackLine(2)]), AUDIO: mixer(TRACKS, [trackLine(1, { under: '580' }), trackLine(2)]) }
  const json = JSON.parse(ok(run(['audio', '1', '--package', 'com.example', '--json'], env)).stdout)
  assert.equal(json.seconds, 1)
  assert.deepEqual(json.threads[0].tracks.map((t) => t.window), [{ underruns: 480, dropouts: 1 }, { underruns: 0, dropouts: 0 }])
  const text = ok(run(['audio', '1', '--package', 'com.example'], env)).stdout
  assert.match(text, /track 1 .*underrun frames 580 \(12.1 ms\); in 1 s: \+480 underrun frames \(10.0 ms\), 1 dropout$/m)
  assert.match(text, /track 2 .*; in 1 s: no underruns$/m)
  const late = { AUDIO0: mixer(TRACKS, [trackLine(1)]), AUDIO: mixer(TRACKS, [trackLine(1), trackLine(2, { under: '2000' })]) }
  const opened = JSON.parse(ok(run(['audio', '1', '--package', 'com.example', '--json'], late)).stdout)
  assert.deepEqual(opened.threads[0].tracks.map((t) => t.window), [{ underruns: 0, dropouts: 0 }, { underruns: 2000, dropouts: 1 }])
  assert.match(run(['audio', '0', '--package', 'com.example']).stderr, /seconds must be a finite number >= 1/)
})

test('a dropout is a run of reads in which underrun frames rose', () => {
  const seen = new Map()
  const read = (underruns, i) => tallyUnderruns(seen, [{ name: 'AudioOut_15', tracks: [{ id: 1, underruns }] }], i === 0)[0].tracks[0].window
  assert.deepEqual([50, 50, 150, 250, 250, 300].map(read).at(-1), { underruns: 250, dropouts: 2 })
})

test('media reads the app\'s session and extrapolates the playing position', () => {
  const session = (pkg, state) => [`    ExoPlayer ${pkg}/ExoPlayer (userId=0)`, '      ownerPid=1234, ownerUid=10100, userId=0',
    `      package=${pkg}`, '      active=true', `      state=PlaybackState {${state}, custom actions=[], active item id=-1, error=null}`,
    '      metadata: size=2, description=Song, Artist']
  const MEDIA = ['MEDIA SESSION SERVICE (dumpsys media_session)', '  Sessions Stack - have 2 sessions:',
    ...session('com.example', 'state=PLAYING(3), position=12000, buffered position=0, speed=1.5, updated=999500, actions=0'),
    ...session('com.other', 'state=2, position=5, buffered position=0, speed=1.0, updated=1, actions=0')].join('\n')
  const json = JSON.parse(ok(run(['media', '--package', 'com.example', '--json'], { MEDIA })).stdout)
  assert.equal(json.now, 1000500)
  assert.deepEqual(json.sessions.map(s => [s.tag, s.state, s.position, s.speed, s.current]), [['ExoPlayer', 'PLAYING', 12000, 1.5, 13500]])
  const paused = MEDIA.replace('PLAYING(3)', 'PAUSED(2)')
  assert.equal(JSON.parse(ok(run(['media', '--package', 'com.example', '--json'], { MEDIA: paused })).stdout).sessions[0].current, 12000)
  assert.match(ok(run(['media', '--package', 'com.example'], { MEDIA })).stdout, /ExoPlayer PLAYING, position 13500 ms \(12000 ms reported 1000 ms ago\), speed 1.5\n  Song, Artist/)
  assert.match(ok(run(['media', '--package', 'com.none'], { MEDIA })).stdout, /com.none: no media session/)
})

test('media keeps same-tag sessions apart, clamps the position and stays inside each session block', () => {
  const MEDIA = ['  Sessions Stack - have 3 sessions:',
    '    Now Playing/Main com.example/Now Playing/Main (userId=0)', '      ownerPid=1234, ownerUid=10100, userId=0', '      package=com.example', '      active=false',
    '      state=PlaybackState {state=REWINDING(5), position=500, buffered position=0, speed=-2.0, updated=1000000, actions=0}',
    '    Now Playing/Main com.example/Now Playing/Main (userId=0)', '      ownerPid=1234, ownerUid=10100, userId=0', '      package=com.example', '      active=true',
    '      state=PlaybackState {state=PLAYING(3), position=700, buffered position=0, speed=, updated=1000510, actions=0}',
    '    ExoPlayer com.example/ExoPlayer (userId=0)', '      ownerPid=1234, ownerUid=10100, userId=0', '      package=com.example',
    '  Other section:', '      state=PlaybackState {state=PLAYING(3), position=9, buffered position=0, speed=1.0, updated=1, actions=0}'].join('\n')
  const { sessions } = JSON.parse(ok(run(['media', '--package', 'com.example', '--json'], { MEDIA })).stdout)
  assert.deepEqual(sessions.map(s => [s.tag, s.active, s.state, s.current, s.ago]),
    [['Now Playing/Main', false, 'REWINDING', 0, 500], ['Now Playing/Main', true, 'PLAYING', null, 0], ['ExoPlayer', false, null, null, null]])
  assert.doesNotMatch(ok(run(['media', '--package', 'com.example'], { MEDIA })).stdout, /NaN/)
})

const fixtureHash = createHash('md5').update(fixtureDex).digest('hex')
const helperCalls = (calls) => calls.filter(c => /app_process|md5sum/.test(c[1] ?? ''))

test('a running daemon answers without starting the helper', async () => {
  const data = { version: 1, windows: [window([node({ text: 'From daemon', x: 7 })])] }
  const daemon = await fakeDaemon(data)
  try {
    const ui = await runWithDaemon(['ui', '--json', '--all', '--windows'], daemon.port)
    assert.equal(ui.status, 0, ui.stderr)
    assert.deepEqual(JSON.parse(ui.stdout), data)
    assert.deepEqual(daemon.requests, [{ hash: fixtureHash, protocol: 4, all: true, windows: true }])
    assert.deepEqual(ui.calls, [['forward', '--list']])
  } finally { await daemon.close() }
})
test('actions go through the daemon, and fall back to input when it cannot inject', async () => {
  const data = { version: 1, windows: [window([node({ text: 'From daemon', x: 7 })])], seq: 3 }
  const daemon = await fakeDaemon(data, { ok: true }, data, { error: 'java.lang.IllegalStateException: x', restart: true })
  try {
    const tap = await runWithDaemon(['tap', '--quiet', 'From daemon'], daemon.port)
    assert.equal(tap.status, 0, tap.stderr)
    assert.deepEqual(daemon.requests[1], { hash: fixtureHash, protocol: 4, cmd: 'tap', x: 7, y: 200 })
    assert.ok(!tap.calls.some((c) => c[1]?.startsWith("'input'")))
    const fallback = await runWithDaemon(['tap', '--quiet', 'From daemon'], daemon.port)
    assert.deepEqual(fallback.calls.filter(isInput).at(-1), shellCommand('input', 'tap', 7, 200))
  } finally { await daemon.close() }
  const bad = await fakeDaemon({ error: 'unknown key KEYCODE_NOPE' })
  try {
    const key = await runWithDaemon(['key', '--quiet', 'KEYCODE_NOPE'], bad.port)
    assert.equal(key.status, 1)
    assert.match(key.stderr, /unknown key KEYCODE_NOPE/)
  } finally { await bad.close() }
})
test('wait sleeps until the daemon reports a change, and ui --json hides the event count', async () => {
  const empty = { version: 1, windows: [window([node({ text: 'Loading' })])], seq: 5 }
  const ready = { version: 1, windows: [window([node({ text: 'Ready' })])], seq: 9 }
  const daemon = await fakeDaemon(empty, { seq: 9 }, ready)
  try {
    const wait = await runWithDaemon(['wait', 'Ready', '5'], daemon.port)
    assert.equal(wait.status, 0, wait.stderr)
    assert.deepEqual(daemon.requests.map((r) => r.cmd ?? 'dump'), ['dump', 'change', 'dump'])
    assert.equal(daemon.requests[1].seq, 5)
  } finally { await daemon.close() }
  const shown = await fakeDaemon(ready)
  try { assert.equal(JSON.parse((await runWithDaemon(['ui', '--json'], shown.port)).stdout).seq, undefined) } finally { await shown.close() }
})
test('ui --wait reads the screen only after the element appears', async () => {
  const empty = { version: 1, windows: [window([node({ text: 'Loading' })])], seq: 5 }
  const ready = { version: 1, windows: [window([node({ text: 'Ready' })])], seq: 9 }
  const daemon = await fakeDaemon(empty, { seq: 9 }, ready)
  try {
    const ui = await runWithDaemon(['ui', '--wait', 'Ready'], daemon.port)
    assert.equal(ui.status, 0, ui.stderr)
    assert.match(ui.stdout, /Ready/)
    assert.doesNotMatch(ui.stdout, /Loading/)
    assert.deepEqual(daemon.requests.map((r) => r.cmd ?? 'dump'), ['dump', 'change', 'dump'])
  } finally { await daemon.close() }
})
test('look --wait checks its arguments before waiting', () => {
  const result = run(['look', 'extra', '--wait', 'Nope'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /usage: adrive look/)
  assert.equal(result.calls.length, 0)
})
test('ui --all --wait prints the read the wait matched', () => {
  const result = ok(run(['ui', '--all', '--wait', 'Delete']))
  assert.deepEqual(result.calls.filter((c) => c[1]?.includes('app_process')).map((c) => c[1].includes('--all')), [true])
  assert.match(result.stdout, /Button text="Delete"/)
})
test('ui --wait lists the last screen when it times out', () => {
  writeFileSync(callsFile, '')
  rmSync(`${callsFile}.d`, { force: true })
  const result = spawnSync(process.execPath, [join(dir, 'adrive.mjs'), 'ui', '--wait', 'Nope'], { encoding: 'utf8', timeout: 15000, env: environment() })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /Button text="Delete"/)
  assert.match(result.stderr, /timed out waiting for "Nope"/)
})
test('mcp look passes wait through', () => {
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look', arguments: { wait: 'Delete' } } }
  const empty = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'look', arguments: { wait: '' } } }
  writeFileSync(callsFile, '')
  rmSync(`${callsFile}.d`, { force: true })
  const result = ok(spawnSync(process.execPath, [join(dir, 'adrive.mjs'), 'mcp'], { input: [call, empty].map((m) => JSON.stringify(m)).join('\n'), encoding: 'utf8', timeout: 5000,
    env: environment({ DUMP0: JSON.stringify({ version: 1, windows: [window([node({ text: 'Loading' })])] }) }) }))
  const [waited, plain] = result.stdout.trim().split('\n').map(JSON.parse)
  assert.equal(waited.result.content[0].text, '[1] Button "Delete"')
  assert.equal(plain.result.content[0].text, '[1] Button "Delete"')
})
test('a missing or stale daemon is started with the current helper, then asked again', async () => {
  const data = { version: 1, windows: [window([node()])] }
  for (const first of [null, { error: 'stale' }]) {
    const daemon = await fakeDaemon(first, data)
    try {
      const result = await runWithDaemon(['ui', '--json'], daemon.port, { ADRIVE_DAEMON_IDLE: '5' })
      assert.equal(result.status, 0, result.stderr)
      assert.deepEqual(JSON.parse(result.stdout), data)
      assert.equal(daemon.requests.length, 2)
      const [check, start] = helperCalls(result.calls)
      assert.match(check[1], /md5sum/)
      assert.match(start[1], new RegExp(`Dump --serve ${fixtureHash} 5 >/dev/null 2>&1 & echo \\$!$`))
    } finally { await daemon.close() }
  }
})
test('a helper that is still stale after a restart says to rebuild', async () => {
  const daemon = await fakeDaemon({ error: 'stale' })
  try {
    const result = await runWithDaemon(['ui'], daemon.port)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /rejects this adrive \(protocol 4\): run \.\/build\.sh/)
  } finally { await daemon.close() }
})
test('a dex built for another protocol fails before any device call', () => {
  const dex = join(dir, 'helper/build/classes.dex')
  try {
    for (const [bytes, built] of [['fixture adrive-protocol-3\0', '3'], ['fixture', 'unknown']]) {
      writeFileSync(dex, bytes)
      const result = run(['ui'])
      assert.equal(result.status, 1)
      assert.match(result.stderr, new RegExp(`protocol ${built}, need 4\\): run \\./build\\.sh`))
      assert.deepEqual(result.calls, [])
      assert.match(ok(run(['daemon', 'stop'])).stdout, new RegExp(`protocol ${built}, need 4`))
    }
  } finally { writeFileSync(dex, fixtureDex) }
})
test('a daemon error is reported; no forward falls back to one helper run', async () => {
  const daemon = await fakeDaemon({ error: 'java.lang.IllegalStateException: no accessible active window' })
  try {
    const failed = await runWithDaemon(['ui'], daemon.port)
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /no accessible active window/)
    assert.deepEqual(helperCalls(failed.calls), [])
  } finally { await daemon.close() }
  const fallback = await runWithDaemon(['ui', '--all'], 0)
  assert.equal(fallback.status, 0, fallback.stderr)
  assert.deepEqual(fallback.calls.slice(0, 2), [['forward', '--list'], ['forward', 'tcp:0', 'localabstract:adrive']])
  assert.match(fallback.calls.at(-1)[1], /Dump --all$/)
  assert.equal((await runWithDaemon(['ui'], 0, { ADRIVE_DAEMON_IDLE: '0' })).status, 1)
})
test('a helper that loses its connection exits, and the command reruns once', async () => {
  const daemon = await fakeDaemon({ error: 'java.lang.IllegalStateException: UiAutomation not connected', restart: true })
  try {
    const result = await runWithDaemon(['ui'], daemon.port)
    assert.equal(result.status, 0, result.stderr)
    assert.match(helperCalls(result.calls).at(-1)[1], /Dump$/)
  } finally { await daemon.close() }
})
test('an input the helper accepted is never sent again, even if the helper dies before answering', async () => {
  const data = { version: 1, windows: [window([node({ text: 'Play', x: 7 })])] }
  const daemon = await fakeDaemon(data, '{"accepted":true}\n')
  try {
    const result = await runWithDaemon(['tap', '--quiet', 'Play'], daemon.port)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /helper stopped during tap, which may have happened; check the screen/)
    assert.equal(daemon.requests.filter((r) => r.cmd === 'tap').length, 1)
    assert.deepEqual(result.calls.filter(isInput), [])
  } finally { await daemon.close() }
  const dead = await fakeDaemon(data, '{"accepted":true}\n{"error":"DeadObjectException","restart":true}\n')
  try {
    const result = await runWithDaemon(['longpress', '--quiet', 'Play'], dead.port)
    assert.match(result.stderr, /helper stopped during longpress/)
    assert.deepEqual(result.calls.filter(isInput), [])
  } finally { await dead.close() }
  const undelivered = await fakeDaemon(data, '{"accepted":true}\n{"error":"UiAutomation not connected","restart":true,"delivered":false}\n', '{"accepted":true}\n{"ok":true}\n')
  try {
    const result = await runWithDaemon(['tap', '--quiet', 'Play'], undelivered.port)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(undelivered.requests.filter((r) => r.cmd === 'tap').length, 2)
  } finally { await undelivered.close() }
  const half = await fakeDaemon(data, '{"accepted":true}\n{"error":"DeadObjectException","restart":true,"delivered":true}\n')
  try {
    const result = await runWithDaemon(['tap', '--quiet', 'Play'], half.port)
    assert.match(result.stderr, /stopped during tap \(DeadObjectException\), which may have happened/)
    assert.equal(half.requests.filter((r) => r.cmd === 'tap').length, 1)
  } finally { await half.close() }
  const done = await fakeDaemon(data, '{"accepted":true}\n{"ok":true}\n')
  try {
    assert.equal((await runWithDaemon(['tap', '--quiet', 'Play'], done.port)).status, 0)
  } finally { await done.close() }
})
test('a one-shot read that crashes is redone once', () => {
  const dump = JSON.stringify({ version: 1, windows: [window([node({ text: 'Again' })])] })
  const result = ok(run(['ui'], { DUMP: dump, SEGV: '0', ADRIVE_NO_DAEMON: '1' }))
  assert.match(result.stdout, /Again/)
})
test('a busy UiAutomation names the client that holds it', () => {
  const busy = (ps) => run(['ui'], { BUSY: '1', PS: ps })
  assert.match(busy('  PID ARGS\n 4242 uiautomator dump\n 5000 ps -A -w -o PID,ARGS\n').stderr, /holds the device: uiautomator \(pid 4242\); stop it, or run adb shell kill 4242, and retry/)
  assert.match(busy(' 77 app_process /system/bin Dump --serve abc 30\n').stderr, /another adrive helper \(pid 77\)/)
  assert.match(busy(' 9 app_process /system/bin com.android.commands.am.Am instrument -w io.appium.uiautomator2.server.test/x\n').stderr, /Appium \(pid 9\)/)
  assert.match(busy(' 8 app_process /system/bin com.android.commands.am.Am instrument -w com.example.test/x\n').stderr, /an instrumentation test \(pid 8\)/)
  assert.match(busy(' 7 com.example.instrumentpanel\n 6 com.example.Dump\n').stderr, /another UI automation client holds the device \(uiautomator, Appium/)
  assert.match(run(['ui'], { BUSY: 'stdout', PS: ' 4242 uiautomator events\n' }).stderr, /uiautomator \(pid 4242\)/)
  assert.match(run(['type', '--', 'hi'], { BUSY: '1', PS: '' }).stderr, /holds the device .*; type --keys still works for printable ASCII/)
  const registered = JSON.stringify({ version: 1, windows: [window([node({ text: 'This email is already registered' })])] })
  assert.match(ok(run(['ui'], { DUMP: registered })).stdout, /already registered/)
})
test('a starting helper is waited on until it answers or exits', async () => {
  const daemon = await fakeDaemon(null)
  try {
    const result = await runWithDaemon(['ui'], daemon.port, { SERVE_PID: '4321\n' })
    assert.equal(result.status, 0, result.stderr)
    const checks = result.calls.filter((c) => /^kill -0 4321/.test(c[1] ?? ''))
    assert.equal(checks.length, 1)
    assert.match(helperCalls(result.calls).at(-1)[1], /Dump$/)
  } finally { await daemon.close() }
})
test('without ANDROID_SERIAL, only the default device\'s forward is used', async () => {
  const daemon = await fakeDaemon({ version: 1, windows: [window([node()])] })
  try {
    const result = await runWithDaemon(['ui'], daemon.port, { ANDROID_SERIAL: '', SERIALNO: 'device-2' })
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(daemon.requests, [])
    assert.deepEqual(result.calls.slice(0, 3), [['get-serialno'], ['forward', '--list'], ['forward', 'tcp:0', 'localabstract:adrive']])
  } finally { await daemon.close() }
})
test('daemon status and stop never start a helper', async () => {
  const daemon = await fakeDaemon({ ok: true, pid: 42, idleSeconds: 30 })
  try {
    const status = await runWithDaemon(['daemon', 'status'], daemon.port)
    assert.equal(status.stdout.trim(), 'running (pid 42, exits after 30 s idle)')
    const stop = await runWithDaemon(['daemon', 'stop'], daemon.port)
    assert.equal(stop.stdout.trim(), 'stopped')
    assert.deepEqual(stop.calls, [['forward', '--list'], ['forward', '--remove', `tcp:${daemon.port}`]])
    assert.deepEqual(daemon.requests, [{ cmd: 'status' }, { cmd: 'stop' }])
  } finally { await daemon.close() }
  const none = await runWithDaemon(['daemon', 'status'], 0)
  assert.equal(none.stdout.trim(), 'not running')
  assert.deepEqual(none.calls, [['forward', '--list']])
  assert.equal(run(['daemon']).status, 1)
  assert.equal(run(['daemon', 'start']).status, 1)
})

test('mcp lists tools and runs them with literal arguments', () => {
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    { id: 3, method: 'tools/call', params: { name: 'tap', arguments: { target: '--nth' } } },
    { id: 4, method: 'tools/call', params: { name: 'tap', arguments: { target: 'delete' } } },
    { id: 5, method: 'tools/call', params: { name: 'tap', arguments: { target: 'delete', nth: '1' } } },
    { id: 6, method: 'missing' },
    { id: 7, method: 'tools/call', params: { name: 'wait', arguments: { query: 'x', seconds: 61 } } },
    { id: 8, method: 'tools/call', params: { name: 'look', arguments: {} } },
    { id: 9, method: 'tools/call', params: { name: 'tap', arguments: { target: '@1' } } },
  ].map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n')
  writeFileSync(callsFile, '')
  const result = ok(spawnSync(process.execPath, [join(dir, 'adrive.mjs'), 'mcp'], {
    input: messages, encoding: 'utf8', timeout: 5000, env: environment() }))
  const replies = result.stdout.trim().split('\n').map(JSON.parse)
  assert.deepEqual(replies.map((r) => r.id), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.equal(replies[0].result.protocolVersion, '2025-06-18')
  assert.ok(replies[1].result.tools.some((t) => t.name === 'clear' && t.annotations.destructiveHint))
  assert.match(replies[2].result.content[0].text, /no element matches "--nth"/)
  assert.equal(replies[2].result.isError, true)
  assert.match(replies[3].result.content[0].text, /^tapped Button text="Delete"/)
  assert.equal(replies[4].result.content[0].text, 'nth must be a number')
  assert.equal(replies[5].error.code, -32601)
  assert.equal(replies[6].result.content[0].text, 'seconds must be <= 60')
  assert.equal(replies[7].result.content[0].text, '[1] Button "Delete"')
  assert.match(replies[8].result.content[0].text, /^tapped Button text="Delete"/)
  assert.deepEqual(recorded().filter((c) => c[0] === 'shell' && c[1].startsWith("'input'")), [shellCommand('input', 'tap', 100, 200), shellCommand('input', 'tap', 100, 200)])
})

const stepsFile = join(dir, 'steps.json')
const stat = (tid, name, ticks) => `${tid} (${name}) S 1 1 0 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 1 0`
const sampleOut = (ticks, pss, frames, p90 = 12) => [`pid 1234`, stat(1234, 'main', ticks[0]), stat(1240, 'RenderThread', ticks[1]),
  '---', `        TOTAL PSS:   ${pss}            TOTAL RSS:   1`, '---',
  `Total frames rendered: ${frames}`, 'Janky frames: 3 (10.00%)', '50th percentile: 6ms', `90th percentile: ${p90}ms`, '99th percentile: 40ms',
  '---', stat(1234, 'main', ticks[0] + 1), stat(1240, 'RenderThread', ticks[1])].join('\n')

test('bad steps fail before invoking adb', () => {
  for (const steps of ['nope', '[]', '{}', '[["run","x"]]', '[["daemon","stop"]]', '[[1]]', '[{"do":["tap","x"],"settle":-1}]']) {
    writeFileSync(stepsFile, steps)
    const result = run(['run', stepsFile, '--package', 'com.example'])
    assert.equal(result.status, 1, steps)
    assert.deepEqual(result.calls, [], steps)
  }
})
test('run reports frames, CPU by thread and PSS per step', () => {
  writeFileSync(stepsFile, JSON.stringify([['tap', 'Delete'], { do: ['key', 'back'], settle: 0.01 }]))
  const result = ok(run(['run', stepsFile, '--package', 'com.example', '--json'], {
    SAMPLE0: sampleOut([10, 5], 1000, 0), SAMPLE1: sampleOut([20, 35], 1500, 30), SAMPLE2: sampleOut([21, 35], 1400, 2) }))
  const { steps } = JSON.parse(result.stdout)
  assert.deepEqual(steps.map((s) => [s.cpuMs, s.threads, s.pssKb, s.pssDeltaKb, s.frames.total]), [
    [390, [{ name: 'RenderThread', ms: 300 }, { name: 'main', ms: 90 }], 1500, 500, 30],
    [0, [], 1400, -100, 2]])
  const idle = JSON.parse(ok(run(['run', stepsFile, '--package', 'com.example', '--json'], { SAMPLE: sampleOut([1, 1], 1000, 0) })).stdout)
  assert.deepEqual(idle.steps[0].frames, { total: 0, janky: 0, p50: null, p90: null, p99: null })
  assert.deepEqual(steps[1].frames, { total: 2, janky: 3, p50: 6, p90: 12, p99: 40 })
  assert.match(steps[0].output, /^tapped Button/)
  const order = result.calls.map((c) => c[1]?.startsWith('p=$(pidof') ? 'sample' : c[1]?.startsWith("'input'") ? 'input' : null).filter(Boolean)
  assert.deepEqual(order, ['sample', 'input', 'sample', 'input', 'sample'])
})
test('a failing step is reported and ends the run', () => {
  writeFileSync(stepsFile, JSON.stringify([['tap', 'Missing'], ['key', 'back']]))
  const result = run(['run', stepsFile, '--package', 'com.example'], { SAMPLE: sampleOut([1, 1], 1000, 5) })
  assert.equal(result.status, 1)
  assert.match(result.stdout, /^1 tap Missing .*FAILED: no element matches/)
  assert.match(result.stderr, /step 1 failed/)
  assert.ok(!result.calls.some((c) => c[1]?.includes('keyevent')))
})
test('a trace is stopped, waited on and pulled', () => {
  writeFileSync(stepsFile, JSON.stringify([['key', 'back']]))
  const out = join(dir, 'run.perfetto-trace')
  const result = ok(run(['run', stepsFile, '--package', 'com.example', '--trace', out], { SAMPLE: sampleOut([1, 1], 1000, 5), ALIVE_ONCE: '1' }))
  assert.equal(readFileSync(out, 'utf8'), 'trace')
  const trace = result.calls.map((c) => c[0] === 'pull' ? 'pull' : c[1]?.split(' ').slice(0, 2).join(' ')).filter((c) => /^(perfetto|kill|pull|rm)/.test(c))
  assert.deepEqual(trace, ['perfetto --background', 'kill -TERM', 'kill -0', 'kill -0', 'pull', 'rm -f'])
  const empty = run(['run', stepsFile, '--package', 'com.example', '--trace', out, '--json'], { SAMPLE: sampleOut([1, 1], 1000, 5), PULL: '' })
  assert.equal(empty.status, 1)
  assert.match(empty.stderr, /empty trace/)
  const report = JSON.parse(empty.stdout)
  assert.equal(report.steps.length, 1)
  assert.equal(report.trace, undefined)
})
test('a failed measurement still stops the trace and reports earlier steps', () => {
  writeFileSync(stepsFile, JSON.stringify([['key', 'back'], ['key', 'home']]))
  const out = join(dir, 'run.perfetto-trace')
  for (const [fail, steps] of [['0', 0], ['2', 1]]) {
    const result = run(['run', stepsFile, '--package', 'com.example', '--trace', out, '--json'], { SAMPLE: sampleOut([1, 1], 1000, 5), FAIL_SAMPLE: fail })
    assert.equal(result.status, 1, fail)
    assert.equal(JSON.parse(result.stdout).steps.length, steps, fail)
    assert.ok(result.calls.some((c) => c[1]?.startsWith('kill -TERM 777')), fail)
  }
})
test('run --repeat saves samples and --baseline flags a slower step', () => {
  writeFileSync(stepsFile, JSON.stringify([['key', 'back']]))
  const base = join(dir, 'base.json')
  const p90s = (shift) => Object.fromEntries([...Array(11).keys()].map((n) => [`SAMPLE${n}`, sampleOut([1, 1], 1000, 5, 12 + (n % 3) + shift)]))
  ok(run(['run', stepsFile, '--package', 'com.example', '--repeat', '10', '--save', base], p90s(0)))
  const saved = JSON.parse(readFileSync(base, 'utf8'))
  assert.equal(saved.steps[0].samples.p90.length, 10)
  const same = ok(run(['run', stepsFile, '--package', 'com.example', '--repeat', '10', '--baseline', base], p90s(0)))
  assert.match(same.stdout, /p90 13 -> 13 ms/)
  assert.doesNotMatch(same.stdout, /REGRESSION/)
  const slower = run(['run', stepsFile, '--package', 'com.example', '--repeat', '10', '--baseline', base], p90s(8))
  assert.equal(slower.status, 1)
  assert.match(slower.stdout, /p90 13 -> 21 ms \(\+8.*REGRESSION/)
  assert.match(slower.stderr, /regression: step 1 p90/)
  const refused = [
    [[['key', 'home']], ['--repeat', '10'], /baseline step 1 is key back, not key home/],
    [[{ do: ['key', 'back'], settle: 1 }], ['--repeat', '10'], /baseline step 1 settles 0 s, not 1 s/],
    [[['key', 'back']], [], /--repeat 1 against 10 baseline rounds cannot detect a change over 1 steps; use --repeat \d+/],
    [[['key', 'back']], ['--repeat', '10', 'com.other'], /saved for com.example, not com.other/],
    [[['key', 'back']], ['--repeat', '10', '--trace', join(dir, 't')], /--trace records one round/],
  ]
  for (const [steps, extra, error] of refused) {
    writeFileSync(stepsFile, JSON.stringify(steps))
    const pkg = extra.at(-1)?.startsWith('com.') ? extra.pop() : 'com.example'
    const result = run(['run', stepsFile, '--package', pkg, '--baseline', base, ...extra])
    assert.match(result.stderr, error)
    assert.deepEqual(result.calls, [])
  }
  writeFileSync(stepsFile, JSON.stringify([['tap', 'Missing']]))
  const failed = run(['run', stepsFile, '--package', 'com.example', '--repeat', '3', '--save', join(dir, 'lost.json')], { SAMPLE: sampleOut([1, 1], 1000, 5) })
  assert.match(failed.stderr, /lost.json was not written/)
})
// Encodes with every filter type in turn, as libpng's adaptive filtering may; readPng skips CRCs, so these are left zero.
function filteredPng(width, height, type, pixel, depth = 8, palette) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type], bpp = Math.max(1, channels * depth / 8), stride = Math.ceil(width * channels * depth / 8)
  const rows = [], prev = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const line = Buffer.alloc(stride)
    for (let x = 0; x < width; x++) for (let k = 0; k < channels; k++) {
      const bit = (x * channels + k) * depth
      line[bit >> 3] |= (pixel(x, y)[k] & ((1 << depth) - 1)) << (8 - depth - bit % 8)
    }
    const filter = y % 5, out = Buffer.alloc(stride + 1)
    out[0] = filter
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
      out[i + 1] = line[i] - [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]
    }
    line.copy(prev)
    rows.push(out)
  }
  const chunk = (kind, body) => { const len = Buffer.alloc(4); len.writeUInt32BE(body.length); return Buffer.concat([len, Buffer.from(kind), body, Buffer.alloc(4)]) }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = depth
  ihdr[9] = type
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), ...(palette ? [chunk('PLTE', Buffer.from(palette))] : []),
    chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}
test('png decoding undoes every filter, for every color type an optimizer may write', () => {
  const pixel = (x, y) => [x * 37 + y * 11, x * 5 ^ y * 3, 255 - x * y, x * 9 + y]
  const palette = [0, 0, 0, 255, 0, 0, 0, 255, 0, 10, 20, 30]
  const cases = [[2, 8, (p) => p.slice(0, 3)], [6, 8, (p) => p.slice(0, 3)], [0, 8, (p) => [p[0], p[0], p[0]]], [4, 8, (p) => [p[0], p[0], p[0]]],
    [0, 1, (p) => Array(3).fill((p[0] & 1) * 255)], [0, 4, (p) => Array(3).fill((p[0] & 15) * 17)], [3, 2, (p) => palette.slice((p[0] & 3) * 3, (p[0] & 3) * 3 + 3)]]
  for (const [type, depth, want] of cases) {
    const img = readPng(filteredPng(7, 10, type, pixel, depth, type === 3 && palette))
    for (let y = 0; y < 10; y++) for (let x = 0; x < 7; x++) {
      assert.deepEqual([...img.data.subarray((y * 7 + x) * 4, (y * 7 + x) * 4 + 4)], [...want(pixel(x, y).map((v) => v & 255)), 255], `type ${type} depth ${depth} at ${x},${y}`)
    }
    assert.ok(readPng(writePng(img)).data.equals(img.data))
  }
  assert.throws(() => readPng(Buffer.from('nope')), /not a PNG/)
  assert.throws(() => readPng(filteredPng(2, 2, 2, pixel, 16)), /unsupported PNG: bit depth 16/)
})
test('snap writes a baseline, ignores masked and system pixels, and writes a diff image on a change', () => {
  const flow = join(dir, 'flow'), shots = join(flow, 'snapshots'), steps = join(flow, 'steps.json'), screen = join(dir, 'screen.png')
  rmSync(flow, { recursive: true, force: true })
  mkdirSync(flow)
  const W = 40, H = 50
  const paint = (rects) => {
    const data = Buffer.alloc(W * H * 4, 255)
    for (const [l, t, r, b, v] of rects) for (let y = t; y < b; y++) for (let x = l; x < r; x++) data.fill(v, (y * W + x) * 4, (y * W + x) * 4 + 3)
    writeFileSync(screen, writePng({ width: W, height: H, data }))
  }
  const DUMP = JSON.stringify({ version: 1, windows: [
    { id: 2, type: 3, layer: 1, package: 'com.android.systemui', nodes: [node({ text: '12:00', left: 0, top: 0, right: 40, bottom: 4 })] },
    window([node({ class: 'android.widget.TextView', text: 'Timer', clickable: false, left: 0, top: 10, right: 20, bottom: 14 })])] })
  const snapRun = (extra = [], env = {}) => run(['run', steps, '--package', 'com.example', ...extra], { SCREENCAP: screen, DUMP, ...env })
  writeFileSync(steps, JSON.stringify([{ do: ['snap', 'home'], mask: ['Timer', '30,30,40,40'] }]))
  paint([])
  const missing = snapRun()
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /no baseline .*home\.png; run with --update-snapshots/)
  assert.match(ok(snapRun(['--update-snapshots'])).stdout, /snap home: wrote .*home\.png/)
  assert.ok(readFileSync(join(shots, 'home.png')).equals(readFileSync(screen)))

  paint([[0, 0, 40, 4, 0], [0, 10, 20, 14, 0], [30, 30, 40, 40, 0]])
  assert.match(ok(snapRun()).stdout, /snap home: 0% of pixels changed \(limit 0\.1%\)/)
  paint([[5, 20, 7, 22, 0]])
  const moved = snapRun()
  assert.equal(moved.status, 1)
  assert.match(moved.stderr, /snap home: 0\.241% of pixels changed, above 0\.1%; see .*home\.diff\.png/)
  const diff = readPng(readFileSync(join(shots, 'home.diff.png')))
  const at = (x, y) => [...diff.data.subarray((y * W + x) * 4, (y * W + x) * 4 + 3)]
  assert.deepEqual(at(5, 20), [255, 0, 0])
  assert.equal(at(1, 1)[2], 255)
  assert.ok(readFileSync(join(shots, 'home.actual.png')).equals(readFileSync(screen)))

  writeFileSync(steps, JSON.stringify([{ do: ['snap', 'home'], threshold: 0.01 }]))
  ok(snapRun())
  assert.throws(() => readFileSync(join(shots, 'home.diff.png')), /ENOENT/)
  const dialog = JSON.stringify({ version: 1, windows: [{ id: 3, type: 3, layer: 2, package: 'android', nodes: [node({ text: 'App isn\'t responding', left: 5, top: 15, right: 35, bottom: 35 })] }, window([])] })
  paint([[5, 15, 35, 35, 0]])
  assert.match(snapRun([], { DUMP: dialog }).stderr, /snap home: 30% of pixels changed/)
  writeFileSync(steps, JSON.stringify([{ do: ['snap', 'home'], mask: ['0,0,40,30'] }]))
  assert.match(snapRun().stderr, /snap home: masks cover 60% of the screen; mask less/)
  writeFileSync(screen, writePng({ width: W, height: H + 1, data: Buffer.alloc(W * (H + 1) * 4) }))
  assert.match(snapRun().stderr, /the screen is 40x51, the baseline 40x50/)
})
test('snap steps are checked before the run, and are CLI-only over MCP', () => {
  for (const [step, error] of [[{ do: ['tap', 'x'], mask: ['y'] }, /mask and threshold apply to snap only/],
    [['snap', '../home'], /expected \["snap", "name"\]/], [['snap'], /expected \["snap", "name"\]/],
    [{ do: ['snap', 'a'], mask: 'Timer' }, /mask must be a list/], [{ do: ['snap', 'a'], threshold: 2 }, /threshold must be <= 1/]]) {
    assert.throws(() => parseSteps(JSON.stringify([step])), error)
  }
  const result = ok(spawnSync(process.execPath, [join(dir, 'adrive.mjs'), 'mcp'], { encoding: 'utf8', timeout: 5000, env: environment(),
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run', arguments: { steps: [['snap', 'home']] } } }) }))
  assert.match(JSON.parse(result.stdout).result.content[0].text, /snap is CLI-only/)
})
test('baseline comparison flags an 8 ms shift and rarely flags noise', () => {
  let seed = 1
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const noisy = (shift) => Array.from({ length: 10 }, () => Math.round(12 + shift + 3 * (rand() + rand() + rand() - 1.5)))
  const verdicts = (shift) => Array.from({ length: 200 }, () =>
    compare({ steps: [{ samples: { p90: noisy(0), janky: [], cpuMs: [], pssKb: [] } }] },
      [{ args: ['key', 'back'], samples: { p90: noisy(shift), janky: [], cpuMs: [], pssKb: [] } }])[0].metrics[0].verdict)
  assert.ok(verdicts(8).every((v) => v === 'regression'))
  assert.ok(verdicts(0).filter((v) => v === 'regression').length < 10)
})
test('mcp run returns per-step JSON, and the measured steps on failure', () => {
  const messages = [
    { id: 1, method: 'tools/call', params: { name: 'run', arguments: { steps: [['key', 'back'], { do: ['tap', 'Delete'], settle: 0 }], package: 'com.example' } } },
    { id: 2, method: 'tools/call', params: { name: 'run', arguments: { steps: [['key', 'back'], ['tap', 'Missing']], package: 'com.example' } } },
    { id: 3, method: 'tools/call', params: { name: 'run', arguments: { steps: 'nope' } } },
    { id: 4, method: 'tools/call', params: { name: 'run', arguments: { steps: [['shot', '/tmp/x.png']] } } },
    { id: 5, method: 'tools/call', params: { name: 'run', arguments: { steps: [['wait', '--windows', '--', 'x', '61']] } } },
    { id: 6, method: 'tools/call', params: { name: 'run', arguments: { steps: [{ do: ['key', 'back'], settle: 61 }] } } },
    { id: 7, method: 'tools/call', params: { name: 'run', arguments: { steps: [['key', 'back']], package: 'com.example', trace: true } } },
    { id: 8, method: 'tools/call', params: { name: 'run', arguments: { steps: [['drag', '--hold', '60001', '--', 'a', 'b']] } } },
    { id: 9, method: 'tools/call', params: { name: 'drag', arguments: { from: 'a', to: 'b', ms: 60001 } } },
  ].map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n')
  writeFileSync(callsFile, '')
  rmSync(`${callsFile}.n`, { force: true })
  const result = ok(spawnSync(process.execPath, [join(dir, 'adrive.mjs'), 'mcp'], {
    input: messages, encoding: 'utf8', timeout: 5000, env: environment({ SAMPLE: sampleOut([1, 1], 1000, 5) }) }))
  const [passed, failed, invalid, shot, wait, settle, traced, longDrag, longTool] = result.stdout.trim().split('\n').map(JSON.parse)
  assert.deepEqual(JSON.parse(passed.result.content[0].text).steps.map((s) => s.frames.total), [5, 5])
  assert.equal(failed.result.isError, true)
  assert.equal(JSON.parse(failed.result.content[0].text).steps.length, 2)
  assert.match(failed.result.content[1].text, /step 2 failed: no element matches "Missing"/)
  assert.equal(invalid.result.content[0].text, 'steps must be an array')
  assert.match(shot.result.content[0].text, /shot is CLI-only/)
  for (const r of [wait, settle, longDrag]) assert.match(r.result.content[0].text, /<= 60 seconds/)
  assert.match(longTool.result.content[0].text, /ms must be <= 60000/)
  const tracePath = JSON.parse(traced.result.content[0].text).trace
  assert.ok(tracePath.startsWith(tmpdir()))
  assert.equal(readFileSync(tracePath, 'utf8'), 'trace')
  rmSync(dirname(tracePath), { recursive: true })
})
test('scroll uses the rotated screen size, then wm size, and fails clearly without either', () => {
  const landscape = ok(run(['scroll', 'down'], { DISPLAYS: '  init=1080x2340 420dpi cur=2340x1080 app=2340x1017', WM_SIZE: 'Physical size: 1080x2340' }))
  assert.deepEqual(landscape.calls.filter(isInput).at(-1), shellCommand('input', 'swipe', 1170, 864, 1170, 216, 300))
  const fallback = ok(run(['scroll', 'down'], { WM_SIZE: 'Physical size: 1080x2340\n' }))
  assert.deepEqual(fallback.calls.filter(isInput).at(-1), shellCommand('input', 'swipe', 540, 1872, 540, 468, 300))
  assert.match(run(['scroll', 'down']).stderr, /could not read the screen size/)
})
test('wait keeps waiting through a screen with no windows', () => {
  const result = run(['wait', 'Delete', '0.5'], { DUMP: JSON.stringify({ version: 1, windows: [] }) })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /timed out waiting/)
  assert.match(run(['ui'], { DUMP: JSON.stringify({ version: 1, windows: [] }) }).stderr, /no accessible window/)
})
test('a gesture the helper cancelled is not replayed through input', async () => {
  const daemon = await fakeDaemon({ error: 'Android refused the gesture after it started; it was cancelled' })
  const result = await runWithDaemon(['tap', '--quiet', '10,20'], daemon.port)
  await daemon.close()
  assert.equal(result.status, 1)
  assert.ok(!result.calls.some((c) => c[1]?.includes("'input'")))
})
test('ADRIVE_NO_DAEMON only disables the daemon when set to 1', async () => {
  const daemon = await fakeDaemon({ ok: true })
  const result = await runWithDaemon(['key', '--quiet', 'back'], daemon.port, { ADRIVE_NO_DAEMON: '0' })
  await daemon.close()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(daemon.requests.length, 1)
})
test('version prints the package version', () => {
  const sha = createHash('sha256').update(fixtureDex).digest('hex')
  assert.equal(ok(run(['--version'])).stdout, `0.0.0\nhelper sha256 ${sha}\n`)
  assert.equal(ok(run(['version'])).stdout, `0.0.0\nhelper sha256 ${sha}\n`)
})
test('skill install copies SKILL.md into the Claude config dir', () => {
  mkdirSync(join(dir, 'skill'), { recursive: true })
  copyFileSync(new URL('../skill/SKILL.md', import.meta.url), join(dir, 'skill/SKILL.md'))
  const config = join(dir, 'claude')
  assert.equal(ok(run(['skill', 'install'], { CLAUDE_CONFIG_DIR: config })).stdout, `installed ${join(config, 'skills/adrive/SKILL.md')}\n`)
  assert.equal(readFileSync(join(config, 'skills/adrive/SKILL.md'), 'utf8'), readFileSync(new URL('../skill/SKILL.md', import.meta.url), 'utf8'))
  assert.notEqual(run(['skill', 'remove'], { CLAUDE_CONFIG_DIR: config }).status, 0)
})
test('mcp answers non-object messages and keeps serving', () => {
  const input = ['null', '[]', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })].join('\n')
  const result = ok(spawnSync(process.execPath, [join(dir, 'adrive.mjs'), 'mcp'], { input, encoding: 'utf8', timeout: 5000, env: environment() }))
  const [first, second, ping] = result.stdout.trim().split('\n').map(JSON.parse)
  assert.equal(first.error.code, -32600)
  assert.equal(second.error.code, -32600)
  assert.deepEqual(ping.result, {})
})

test('look numbers actionable elements, and a ref follows its element only while one node matches', () => {
  const serial = `look-${process.pid}`
  const play = node({ text: 'Play', x: 10, y: 20 })
  const screen = (nodes) => ({ DUMP: JSON.stringify({ version: 1, windows: [window(nodes)] }), SERIALNO: serial, ANDROID_SERIAL: '' })
  const label = node({ class: 'android.widget.TextView', text: 'Title', clickable: false })
  const field = node({ class: 'android.widget.EditText', text: '', id: 'app:id/name', clickable: false, editable: true })
  const seek = node({ class: 'android.widget.SeekBar', text: '', clickable: false, left: 0, right: 1000, y: 500 })
  const taps = (result) => result.calls.filter((c) => c[0] === 'shell' && c[1].startsWith("'input'"))
  // Before any look, @text is still matched as text.
  assert.deepEqual(ok(run(['tap', '@2024'], screen([node({ text: '@2024', x: 7 })]))).calls.filter(isInput).at(-1), shellCommand('input', 'tap', 7, 200))
  assert.match(run(['tap', '@1'], screen([play])).stderr, /no refs yet and no element matches "@1"/)
  const look = ok(run(['look'], screen([label, play, node(), field, seek])))
  assert.equal(look.stdout, '[1] Button "Play"\n[2] Button "Delete"\n[3] EditText "name" editable\n[4] SeekBar\n')
  assert.deepEqual(ok(run(['tap', '@2'], screen([play, node()]))).calls.filter(isInput).at(-1), shellCommand('input', 'tap', 100, 200))
  assert.deepEqual(ok(run(['slide', '@4', '1'], screen([seek]))).calls.filter(isInput).at(-1), shellCommand('input', 'swipe', 24, 500, 976, 500, 700))
  // A unique ID keeps the ref through a changed label.
  ok(run(['tap', '@3'], screen([{ ...field, text: 'Ada' }])))
  // A moved element is tapped where it is now.
  const moved = ok(run(['tap', '@1'], screen([node({ text: 'Play', x: 60, y: 900, top: 850, bottom: 950 })])))
  assert.match(moved.stdout, /^tapped Button text="Play" .*@60,900 .* \(@1 moved from @10,20\)\n/)
  assert.deepEqual(moved.calls.filter(isInput).at(-1), shellCommand('input', 'tap', 60, 900))
  assert.deepEqual(ok(run(['tap', '@3'], screen([{ ...field, x: 5, y: 6, top: 0 }]))).calls.filter(isInput).at(-1), shellCommand('input', 'tap', 5, 6))
  for (const [args, now, error] of [
    [['tap', '@1'], [node()], /@1 \[1\] Button "Play" is gone or changed its label/],
    [['tap', '@1'], [node({ text: 'Play', clickable: false, top: 900 })], /@1 .* is gone/],
    [['tap', '@3'], [{ ...field, text: 'Bob', top: 0 }], /@3 .* is gone or changed its label/],
    [['tap', '@1'], [node({ text: 'Play', top: 0 }), node({ text: 'Play', top: 900 })], /@1 .* moved and now matches 2 elements/],
    [['tap', '@4'], [{ ...seek, top: 0 }], /@4 .* moved and has no label to follow/],
    [['tap', '@9'], [play], /@9 is not in the last look \(4 refs\)/],
    [['tap', '@3'], [{ ...field, text: 'a' }, { ...field, text: 'b', top: 0 }], /@3 .* is gone or changed its label/],
    [['tap', '@1', '--nth', '0'], [play], /--nth does not apply to refs/],
    [['tap', '@1', '--windows'], [play], /from `adrive look`; pass the same --windows/]]) {
    const result = run(args, screen(now))
    assert.match(result.stderr, error)
    assert.deepEqual(taps(result), [])
  }
  // A resize around the same center is not a move.
  assert.doesNotMatch(ok(run(['tap', '@1'], screen([{ ...play, left: 0, right: 200 }]))).stdout, /moved/)
})

test('a moved ref is not followed when another element could be the one tapped', () => {
  const serial = `follow-${process.pid}`
  const env = (windows) => ({ DUMP: JSON.stringify({ version: 1, windows }), SERIALNO: serial, ANDROID_SERIAL: '' })
  const screen = (nodes) => env([window(nodes)])
  const taps = (result) => result.calls.filter(isInput)
  const fails = (args, before, now, error) => {
    ok(run(['look', ...args.filter((a) => a === '--windows')], before))
    const result = run(['tap', ...args], now)
    assert.match(result.stderr, error)
    assert.deepEqual(taps(result), [])
  }
  const play = (top) => node({ text: 'Play', top, bottom: top + 100, y: top + 50 })
  fails(['@1'], screen([play(0), play(500)]), screen([play(900)]), /moved and the last look had others like it/)
  const list = node({ class: 'android.widget.ListView', text: '', clickable: false, scrollable: true, left: 0, top: 0, right: 1000, bottom: 2000 })
  fails(['@2'], screen([list, play(500)]), screen([list, play(900)]), /moved inside a scrolling list/)
  const dialog = { ...window([play(900)], 2), package: 'com.example' }
  fails(['--windows', '@1'], env([window([play(0)])]), env([dialog, window([])]), /is gone/)
})

test('actions print what changed once the screen settles, ignoring animating labels', () => {
  const label = (text, top) => node({ class: 'android.widget.TextView', text, clickable: false, top, bottom: top + 50 })
  const screen = (i, nodes) => JSON.stringify({ version: 1, windows: [window([label(`0:0${i}`, 0), ...nodes])] })
  const env = { DUMP0: screen(0, [node(), label('taps 1', 300), label('Loading', 400)]) }
  for (let i = 1; i < 40; i++) env[`DUMP${i}`] = screen(i, [node(), label('taps 2', 300), node({ text: 'Ready', top: 500 })])
  const result = ok(run(['tap', 'Delete'], env))
  assert.equal(result.stdout, 'tapped Button text="Delete" clickable @100,200 [50,150,150,250]\n'
    + 'appeared: Button "Ready"\ngone: TextView "Loading"\nchanged: TextView "taps 1" -> "taps 2"\n')
  // The target lookup doubles as the screen before.
  assert.equal(result.calls.slice(0, result.calls.findIndex(isInput)).filter((c) => c[1]?.includes('app_process')).length, 1)
  const json = JSON.parse(ok(run(['tap', '--json', 'Delete'], env)).stdout)
  assert.match(json.done, /^tapped/)
  assert.deepEqual([json.settled, json.appeared.map((n) => n.text), json.gone.map((n) => n.text), json.changed.map((c) => c.to.text)],
    [true, ['Ready'], ['Loading'], ['taps 2']])
  assert.equal(ok(run(['key', 'back'])).stdout, 'no change\n')
  const many = { DUMP0: JSON.stringify({ version: 1, windows: [window(Array.from({ length: 12 }, (_, i) => node({ text: `Stem ${i}` })))] }),
    DUMP: JSON.stringify({ version: 1, windows: [{ ...window([]), package: 'com.launcher' }] }) }
  const back = ok(run(['key', 'back'], many)).stdout.split('\n')
  assert.deepEqual([back[0], back[1], back.at(-2), back.length], ['left com.example -> com.launcher', 'gone: Button "Stem 0"', 'gone: 2 more', 13])
  assert.deepEqual(JSON.parse(ok(run(['key', '--json', 'back'], many)).stdout).left, { from: 'com.example', to: 'com.launcher' })
  const keyboard = { id: 9, type: 2, layer: 1, package: 'com.keyboard', nodes: [] }
  const typing = { DUMP0: JSON.stringify({ version: 1, windows: [window([])] }), DUMP: JSON.stringify({ version: 1, windows: [keyboard, window([])] }) }
  assert.doesNotMatch(ok(run(['tap', '--windows', '5,5'], typing)).stdout, /left/)
  assert.equal(ok(run(['key', '--quiet', 'back'])).stdout, '')
  assert.match(run(['key', '--quiet', '--json', 'back']).stderr, /cannot be combined/)
})

test('a layout that keeps moving is reported after 2 s, not waited on forever', () => {
  const env = {}
  for (let i = 0; i < 80; i++) env[`DUMP${i}`] = JSON.stringify({ version: 1, windows: [window([node({ top: i })])] })
  const result = ok(run(['key', 'back'], env))
  assert.match(result.stdout, /still changing after 2 s\n$/)
})

test('type takes options only before an explicit --', () => {
  const quiet = ok(run(['type', '--quiet', '--', 'hi']))
  assert.equal(quiet.stdout, '')
  assert.deepEqual(typed(quiet), ['hi'])
  for (const flag of ['--quiet', '--append', '--keys', '--json'])
    assert.match(run(['type', flag, 'hi']).stderr, new RegExp(`put type options before --: adrive type ${flag} -- <text>`))
  const empty = ok(run(['type', '--quiet', '--', '']))
  assert.ok(empty.calls.some((c) => / --set-text - ?/.test(c[1] ?? '')), 'empty text is sent as -')
  assert.deepEqual(typed(ok(run(['type', '--append', '--quiet', '--', 'hi']))), ['hi [append]'])
  for (const text of [['hello', '--', 'world'], ['--foo', '--', 'x']]) {
    assert.deepEqual(typed(ok(run(['type', '--quiet', '--', ...text]))), [text.join(' ')])
    assert.deepEqual(typed(ok(run(['type', ...text]))), [text.join(' ')])
  }
})
test('type sets any Unicode text and fails when the field shows something else', async () => {
  for (const text of ['Größe', '日本語', '👍🏽 ok', 'line one\nline two', "a'b; $(echo bad) %s"]) {
    const result = ok(run(['type', '--quiet', '--', text]))
    assert.deepEqual(typed(result), [text])
    assert.deepEqual(result.calls.filter(isInput), [])
  }
  const shown = (fields) => ({ SET_TEXT: JSON.stringify({ ok: true, value: 'line one\nline two', password: false, ...fields }) })
  assert.match(run(['type', '--quiet', '--', 'line one\nline two'], shown({ text: 'line oneline two' })).stderr,
    /the field shows "line oneline two", not "line one\\nline two"/)
  ok(run(['type', '--quiet', '--', 'secret'], shown({ text: '••••••', password: true })))
  assert.match(run(['type', '--quiet', '--', 'x'], { SET_TEXT: '{"error":"no focused text field; tap one first"}' }).stderr, /no focused text field/)
  const daemon = await fakeDaemon('{"accepted":true}\n{"ok":true,"value":"日本語","text":"日本語","password":false}\n')
  try {
    const result = await runWithDaemon(['type', '--quiet', '--', '日本語'], daemon.port)
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(daemon.requests, [{ hash: fixtureHash, protocol: 4, cmd: 'text', text: '日本語', append: false }])
  } finally { await daemon.close() }
})
test('a toggled switch is a change, and the daemon settles once no event arrives', async () => {
  const mute = (checked) => node({ class: 'android.widget.Switch', text: 'Mute', checkable: true, checked })
  const before = { version: 1, windows: [window([mute(false)])], seq: 5 }
  const after = { version: 1, windows: [window([mute(true)])], seq: 7 }
  const daemon = await fakeDaemon(before, { ok: true }, after, { seq: 7 })
  try {
    const tap = await runWithDaemon(['tap', 'Mute'], daemon.port)
    assert.equal(tap.status, 0, tap.stderr)
    assert.match(tap.stdout, /\nchanged: Switch "Mute" unchecked -> checked\n$/)
    assert.deepEqual(daemon.requests.map((r) => r.cmd ?? 'dump'), ['dump', 'tap', 'dump', 'change'])
    assert.equal(daemon.requests[3].seq, 7)
  } finally { await daemon.close() }
})
test('a change that lands after the first settle read is still reported', async () => {
  const mute = (checked) => node({ class: 'android.widget.Switch', text: 'Mute', checkable: true, checked })
  const before = { version: 1, windows: [window([mute(false)])], seq: 5 }
  const after = { version: 1, windows: [window([mute(true)])], seq: 8 }
  const daemon = await fakeDaemon(before, { ok: true }, { ...before, seq: 6 }, { seq: 8 }, after, { seq: 8 })
  try {
    const tap = await runWithDaemon(['tap', 'Mute'], daemon.port)
    assert.equal(tap.status, 0, tap.stderr)
    assert.match(tap.stdout, /\nchanged: Switch "Mute" unchecked -> checked\n$/)
  } finally { await daemon.close() }
})

const started = (n) => 'I/ReactNativeJS( 1234): Running "App" with {}\n'.repeat(n)
test('reload sends Metro a reload and waits for the JS to restart', async () => {
  const frames = [], sockets = []
  const metro = createHttpServer()
  metro.on('upgrade', (_req, socket) => {
    sockets.push(socket)
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (b) => frames.push(Buffer.from(b.subarray(6).map((x, i) => x ^ b[2 + i % 4])).toString()))
  })
  await new Promise((resolve) => metro.listen(0, resolve))
  try {
    writeFileSync(callsFile, '')
    rmSync(`${callsFile}.js`, { force: true })
    const child = spawn(process.execPath, [join(dir, 'adrive.mjs'), 'reload', '--quiet', '--port', String(metro.address().port)],
      { env: environment({ JSLOG0: started(1), JSLOG: started(2) }), timeout: 10000 })
    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    const status = await new Promise((resolve) => child.on('close', resolve))
    assert.equal(status, 0)
    assert.equal(stdout.trim(), `reloaded com.example through Metro on port ${metro.address().port}`)
    assert.deepEqual(frames.map(JSON.parse), [{ version: 2, method: 'reload' }])
    assert.ok(!recorded().some(isInput))
  } finally { sockets.forEach((s) => s.destroy()); await new Promise((resolve) => metro.close(resolve)) }
})

test('reload falls back to the dev menu, only in the app and only in React Native\'s menu', () => {
  const menu = JSON.stringify({ version: 1, windows: [window([node({ text: 'Reload', x: 10, y: 20 }), node({ text: 'Change Bundle Location', y: 90 })])] })
  const r = ok(run(['reload', '--quiet', '--port', '1'], { DUMP: menu, JSLOG0: started(1), JSLOG1: started(1), JSLOG: started(2) }))
  assert.match(r.stdout, /^reloaded com\.example through the dev menu \(no Metro on port 1 /)
  assert.deepEqual(r.calls.filter(isInput), [shellCommand('input', 'keyevent', 82), shellCommand('input', 'tap', 10, 20)])

  const other = run(['reload', '--quiet', '--port', '1', '--package', 'com.other'], { JSLOG: started(1) })
  assert.equal(other.status, 1)
  assert.match(other.stderr, /bring com\.other to the foreground/)
  assert.ok(!other.calls.some(isInput))

  const browser = JSON.stringify({ version: 1, windows: [window([node({ text: 'Reload' })])] })
  const release = run(['reload', '--quiet', '--port', '1'], { DUMP: browser, JSLOG: started(1) }, 15000)
  assert.equal(release.status, 1)
  assert.match(release.stderr, /opened no React Native dev menu/)
  assert.deepEqual(release.calls.filter(isInput), [shellCommand('input', 'keyevent', 82), shellCommand('input', 'keyevent', 4)])
  assert.ok(release.calls.some((c) => c[1]?.startsWith('logcat -d -v brief -t 1700000000.000 ')))

  const port = run(['reload', '--port', '80810'])
  assert.equal(port.status, 1)
  assert.match(port.stderr, /--port must be <= 65535/)
})
