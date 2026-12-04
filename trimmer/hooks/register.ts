import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

// trimmer: shell output is cleaned before Claude reads it.
//  - always: colour codes, progress-bar redraws (\r) and runs of blank lines go
//  - normal commands: 4+ identical lines become one line + "[repeated N×]";
//    over 250 lines keeps the first 100 and last 60, plus any error/warning lines from the middle
//  - file reads (cat, sed -n, grep, git diff...) are only cleaned, never cut
//  - commands that delete or change things (rm, mv, git reset...) are never touched
//  - anything cut is saved whole in ~/.cache/trimmer/N.txt and the note says where
//  - put "notrim" anywhere in a command to skip it; /trimmer off turns it all off

const isOn = atom({ plugin: 'trimmer', key: 'isOn' } as const, true)

const MIN_CHARS = 2000            // smaller outputs pass straight through
const MAX_LINES = 250, HEAD = 100, TAIL = 60, KEEP_MID = 30
const READS = new Set(['cat', 'head', 'tail', 'sed', 'grep', 'rg', 'egrep', 'jq', 'awk', 'diff', 'less', 'nl', 'wc', 'sort', 'uniq', 'cut', 'tr', 'column', 'xxd', 'od', 'strings', 'base64', 'sha256sum', 'md5sum'])
const READ_GIT = /^git\s+(diff|show|log|blame|cat-file)\b/
const DANGER = new Set(['rm', 'rmdir', 'mv', 'dd', 'mkfs', 'wipefs', 'shred', 'truncate', 'fdisk', 'parted', 'sgdisk', 'chmod', 'chown', 'sudo'])
const DANGER_GIT = /^git\s+(reset|clean|push|checkout|restore|rebase|branch\s+-D|stash\s+drop)\b/
const IMPORTANT = /error|fail|fatal|exception|traceback|panic|warn|denied|not found|cannot|unable|refused|killed|segfault|✘|✗/i

let HOME = ''
let slot = 0

// first word of each part of the command line, past `cd x &&`, VAR=val and `env`
function heads(cmd: string): string[] {
  return cmd.split(/&&|\|\||;|\||\n/).map(p => {
    const w = p.trim().split(/\s+/).filter(x => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(x) && x !== 'env' && x !== 'time' && x !== 'nice')
    return w.slice(0, 3).join(' ')
  }).filter(Boolean)
}
const first = (h: string) => (h.split(' ')[0] ?? '').replace(/^.*\//, '')

function kind(cmd: string): 'skip' | 'read' | 'full' {
  if (/notrim/i.test(cmd) || cmd.includes('.cache/trimmer')) return 'skip'
  const hs = heads(cmd)
  if (hs.some(h => DANGER.has(first(h)) || DANGER_GIT.test(h))) return 'skip'
  const last = hs[hs.length - 1] ?? ''
  if (READS.has(first(last)) || READ_GIT.test(last)) return 'read'
  return 'full'
}

// colour codes, terminal titles, \r redraws, trailing spaces, 3+ blank lines
function clean(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Z0-9]/g, '')
    .split('\n')
    .map(l => { const i = l.lastIndexOf('\r', l.length - 2); return (i >= 0 ? l.slice(i + 1) : l).replace(/[\r\s]+$/, '') })
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
}

function squeeze(lines: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < lines.length;) {
    let j = i + 1
    while (j < lines.length && lines[j] === lines[i]) j++
    const n = j - i
    if (n >= 4) out.push(lines[i] ?? '', `   [line above repeated ${n}×]`)
    else for (let k = i; k < j; k++) out.push(lines[k] ?? '')
    i = j
  }
  return out
}

function cut(lines: string[], file: string): string[] {
  if (lines.length <= MAX_LINES) return lines
  const mid = lines.slice(HEAD, lines.length - TAIL)
  const keep = mid.filter(l => IMPORTANT.test(l)).slice(0, KEEP_MID).map(l => `  ⋮ ${l}`)
  return [
    ...lines.slice(0, HEAD),
    `[trimmer: ${mid.length} middle lines cut${keep.length ? `, ${keep.length} error/warning lines kept below` : ''}. Full output: ${file}]`,
    ...keep,
    ...lines.slice(lines.length - TAIL),
  ]
}

async function trimText($: EngineInterface, text: string, how: 'read' | 'full', tag: string): Promise<{ text: string; isCut: boolean }> {
  let t = clean(text)
  if (how === 'read') return { text: t, isCut: false }
  const lines = squeeze(t.split('\n'))
  if (lines.length <= MAX_LINES) return { text: lines.join('\n'), isCut: false }
  slot = (slot + 1) % 20
  const file = `${HOME}/.cache/trimmer/${slot}-${tag}.txt`
  try { await $.fs.write(file, t) } catch { return { text: lines.join('\n'), isCut: false } }   // no copy, no cut
  t = cut(lines, file).join('\n')
  return { text: t, isCut: true }
}

const kb = (n: number) => n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`


export const register: Register = on => {

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    HOME = (await $.env.get('HOME')) || HOME
    if (!HOME) return r
    if ((await $.store.get('isOn')) === false) await update($, isOn, () => false)
    $.process.run(['mkdir', '-p', `${HOME}/.cache/trimmer`]).catch(() => {})
    $.command.register({ name: 'trimmer', description: 'Shell-output trimmer: /trimmer on | off | stats' })
    return r
  })

  on('command.run', { command: 'trimmer' }, async ($, e) => {
    const arg = (e.args || '').trim().toLowerCase()
    if (arg === 'on' || arg === 'off') {
      await update($, isOn, () => arg === 'on')
      await $.store.set('isOn', arg === 'on')
      return { text: `Trimmer is **${arg}**.` }
    }
    const runs = Number(await $.store.get('runs')) || 0
    const saved = Number(await $.store.get('saved')) || 0
    const state = (await read($, isOn)) ? 'on' : 'off'
    return { text: `Trimmer is **${state}**. It has trimmed ${runs} outputs and saved about ${kb(saved)} (~${Math.round(saved / 4 / 1000)}k tokens) so far.\n**/trimmer on | off** switches it. Put \`notrim\` in a command to skip it once. Full copies of cut output: \`~/.cache/trimmer/\`.` }
  }).catch(() => ({ text: 'Trimmer: that command failed.' }))

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError) return ran
    const res = ran.result
    if (!res || typeof res.stdout !== 'string') return ran
    if (res.isImage || res.backgroundTaskId || res.stdoutHoldsOutputEnd || res.persistedOutputPath) return ran
    const before = res.stdout.length + (res.stderr?.length ?? 0)
    if (before < MIN_CHARS || !(await read($, isOn))) return ran
    const how = kind(e.command)
    if (how === 'skip') return ran

    const out = await trimText($, res.stdout, how, 'out')
    const err = await trimText($, res.stderr ?? '', how, 'err')
    const after = out.text.length + err.text.length
    const saved = before - after
    if (saved < 200) return ran

    await $.store.set('runs', (Number(await $.store.get('runs')) || 0) + 1)
    await $.store.set('saved', (Number(await $.store.get('saved')) || 0) + saved)
    if (out.isCut || err.isCut || saved > 4000) $.ui.toast(`✂ trimmer: ${kb(before)} → ${kb(after)}`, { timeoutMs: 4000 })
    return { ...ran, result: { ...res, stdout: out.text, stderr: err.text } }
  }).catch(($, e, next) => next(e))   // if trimming breaks, Claude gets the untouched output
}
