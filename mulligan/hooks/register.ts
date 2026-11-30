import type { EngineInterface, Register } from 'claude-code'

// mulligan (2026-11-29): before a shell command that deletes, moves or rewrites files, save a copy of
// those files with ~/.local/bin/mulligan (home folder only, up to 2 GB, newest 30 kept).
// /mulligan = list safety copies, /mulligan restore [N] = put copy N back (1 = newest).

// Resolved at runtime so this is not tied to the author's machine.
let HOME = ''
async function ensureHome($: EngineInterface): Promise<void> {
  if (!HOME) HOME = (await $.env.get('HOME')) ?? ''
}
function tool(): string { return `${HOME}/.local/bin/mulligan` }
let warned = false
const RISKY = /^(sudo\s+)?(rm|rmdir|unlink|shred|truncate|mv|trash|trash-put)\s|^gio\s+(trash|remove|move)\s|^sed\s+(-[a-zA-Z]*i|--in-place)/

function segments(cmd: string): string[] {
  const out: string[] = []; let cur = ''; let q: string | null = null
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] ?? ''
    if (q) { if (c === q) q = null; cur += c; continue }
    if (c === '"' || c === "'") { q = c; cur += c; continue }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && cmd[i + 1] === '&')) { out.push(cur.trim()); cur = ''; if (cmd[i + 1] === c) i++; continue }
    cur += c
  }
  out.push(cur.trim()); return out.filter(Boolean)
}

function words(seg: string): string[] {
  const out: string[] = []; let cur = ''; let q: string | null = null; let had = false
  for (const c of seg) {
    if (q) { if (c === q) q = null; else cur += c; continue }
    if (c === '"' || c === "'") { q = c; had = true; continue }
    if (/\s/.test(c)) { if (cur || had) out.push(cur); cur = ''; had = false; continue }
    cur += c
  }
  if (cur || had) out.push(cur); return out
}

function home(p: string): string {
  return p === '~' ? HOME : p.startsWith('~/') ? HOME + p.slice(1) : p.replace(/^\$\{?HOME\}?(?=\/|$)/, HOME)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    $.command.register({ name: 'mulligan', description: 'List safety copies made before risky commands; "restore [N]" puts one back' })
    return r
  })

  on('command.run', { command: 'mulligan' }, async ($, e) => {
    await ensureHome($)
    const a = e.args.trim().split(/\s+/).filter(Boolean)
    const argv = a[0] === 'restore' ? [tool(), 'restore', a[1] ?? '1'] : [tool(), 'list']
    const r = await $.process.run(argv, { timeoutMs: 120_000 })
    return { text: (r.stdout || r.stderr || 'done').trim() }
  })

  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    await ensureHome($)
    if (!HOME) return next(e)
    const paths: string[] = []
    for (const seg of segments(e.command)) {
      const s = seg.replace(/^(\w+=\S+\s+)+/, '')
      if (!RISKY.test(s + ' ')) continue
      const w = words(s)
      let i = w[0] === 'sudo' ? 2 : 1
      if (w[0] === 'gio' || w[1] === 'gio') i++
      if (w[0] === 'sed') { for (; i < w.length; i++) { const x = w[i] ?? ''; if (!x.startsWith('-')) { i++; break } } }   // skip the sed script
      for (; i < w.length; i++) {
        const x = w[i] ?? ''
        if (x.startsWith('-') || /^[0-9]*[<>]/.test(x)) continue
        const p = home(x)
        if (p.startsWith('/tmp/')) continue
        paths.push(p)
      }
    }
    if (paths.length) {
      try {
        const r = await $.process.run([tool(), 'snap', e.command.slice(0, 300), ...paths], { timeoutMs: 120_000 })
        const out = (r.stdout || '') + (r.stderr || '')
        if (out.startsWith('snapshot')) {
          $.ui.status('mulligan: safety copy saved (/mulligan to undo)')
        } else if (!warned) {
          // Never silently pretend a copy was made. A safety net you believe in and do not
          // have is worse than none, because you stop being careful.
          warned = true
          $.ui.toast(`mulligan: NO safety copy was made - ${out.trim().slice(0, 120) || `${tool()} not found or not executable`}`)
        }
      } catch (err) {
        if (!warned) {
          warned = true
          $.ui.toast(`mulligan: NO safety copy was made - could not run ${tool()}`)
        }
      }
    }
    return next(e)
  })
}
