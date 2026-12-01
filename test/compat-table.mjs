#!/usr/bin/env node
// Prints a Markdown table, API level x check, from the compat-<api>-<round>/compat.tsv files that test/smoke.sh wrote.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2] ?? '.'
if (!existsSync(dir)) { console.log('No emulator results.'); process.exit(0) }
const NAMES = { fixture: 'Views', compose: 'Compose', flutter: 'Flutter', 'react-native': 'React Native' }

// api -> check -> results across rounds; a round with no results did not run.
const apis = new Map()
for (const d of readdirSync(dir).filter((d) => d.startsWith('compat-'))) {
  const api = d.slice('compat-'.length).replace(/-\d+$/, '').replace(/\.0$/, '')
  const file = join(dir, d, 'compat.tsv')
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []
  const row = apis.get(api) ?? { rounds: 0, missed: 0, cells: new Map() }
  row.rounds++
  if (!lines.length) row.missed++
  for (const [check, result] of lines.map((l) => l.split('\t'))) {
    row.cells.set(check, [...(row.cells.get(check) ?? []), result])
  }
  apis.set(api, row)
}

function mark(results = []) {
  const pass = results.filter((r) => r === 'pass').length, fail = results.filter((r) => r === 'fail').length
  if (!pass && !fail) return results.length ? '–' : '?'
  if (!fail) return '✅'
  if (!pass) return '❌'
  return `⚠️ ${pass}/${pass + fail}`
}
const rows = [...apis].sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]))
const checks = [...new Set(rows.flatMap(([, r]) => [...r.cells.keys()]))]
const out = [
  `| API | ${checks.map((c) => NAMES[c] ?? `\`${c}\``).join(' | ')} |`,
  `|---|${checks.map(() => ':-:|').join('')}`,
  ...rows.map(([api, r]) => r.cells.size
    ? `| ${api}${r.missed ? ` (${r.missed} of ${r.rounds} did not run)` : ''} | ${checks.map((c) => mark(r.cells.get(c))).join(' | ')} |`
    : `| ${api} | did not run${' |'.repeat(checks.length)}`),
]
console.log(out.join('\n'))
