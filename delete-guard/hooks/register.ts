import type { EngineInterface, Register } from 'claude-code'

// delete-guard (2026-11-29): before a shell command deletes files, list exactly what it would remove
// and put the question to the person. Claude's own scratch folders (/tmp/claude-*) pass without asking.

// Resolved at runtime, so this works on anyone's machine rather than the author's.
let HOME = ''
async function ensureHome($: EngineInterface): Promise<void> {
  if (!HOME) HOME = (await $.env.get('HOME')) ?? ''
}
const SCRATCH = /^\/tmp\/claude-/
const MAX_SHOW = 15
const MAX_COUNT = 5000

// first words that delete; value = how many leading words to skip before the paths
const VERBS: Array<[RegExp, string]> = [
  [/^(sudo\s+)?rm\s/, 'delete'],
  [/^(sudo\s+)?rmdir\s/, 'delete folder'],
  [/^(sudo\s+)?unlink\s/, 'delete'],
  [/^(sudo\s+)?shred\s/, 'shred (destroy)'],
  [/^gio\s+(trash|remove)\s/, 'move to Trash / delete'],
  [/^trash(-put)?\s/, 'move to Trash'],
]

type Target = { path: string; lines: string[]; count: number }

function splitSegments(cmd: string): string[] {
  // good enough for the commands Claude writes: split on ; && || | and newlines outside quotes
  const out: string[] = []; let cur = ''; let q: string | null = null
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (q) { if (c === q) q = null; cur += c; continue }
    if (c === '"' || c === "'") { q = c; cur += c; continue }
    if (c === ';' || c === '\n' || c === '|' || (c === '&' && cmd[i + 1] === '&')) {
      out.push(cur.trim()); cur = ''; if (c === '&' || (c === '|' && cmd[i + 1] === '|')) i++; continue
    }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out.filter(Boolean)
}

function words(seg: string): string[] {
  const out: string[] = []; let cur = ''; let q: string | null = null; let had = false
  for (const c of seg) {
    if (q) { if (c === q) q = null; else cur += c; continue }
    if (c === '"' || c === "'") { q = c; had = true; continue }
    if (/\s/.test(c)) { if (cur || had) out.push(cur); cur = ''; had = false; continue }
    cur += c
  }
  if (cur || had) out.push(cur)
  return out
}

function expandHome(p: string): string {
  if (p === '~') return HOME
  if (p.startsWith('~/')) return HOME + p.slice(1)
  return p.replace(/^\$HOME(?=\/|$)/, HOME).replace(/^\$\{HOME\}(?=\/|$)/, HOME)
}

function globToRe(g: string): RegExp {
  return new RegExp('^' + g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$')
}

async function countDir($: EngineInterface, dir: string, budget: { n: number }): Promise<number> {
  let n = 0
  let entries: Array<{ name: string; kind?: string }> = []
  try { entries = (await $.fs.list(dir)) as any } catch { return 0 }
  for (const ent of entries) {
    if (budget.n <= 0) break
    const p = `${dir}/${ent.name}`
    let kind = ent.kind
    if (!kind) { try { kind = (await $.fs.stat(p)).kind } catch { continue } }
    if (kind === 'dir') n += await countDir($, p, budget)
    else { n++; budget.n-- }
  }
  return n
}

async function resolveArg($: EngineInterface, arg: string): Promise<string[]> {
  const p = expandHome(arg)
  if (!/[*?[]/.test(p)) return [p]
  const slash = p.lastIndexOf('/')
  const dir = slash >= 0 ? p.slice(0, slash) || '/' : '.'
  const pat = globToRe(slash >= 0 ? p.slice(slash + 1) : p)
  try {
    const ents = (await $.fs.list(dir)) as any as Array<{ name: string }>
    return ents.filter(e => pat.test(e.name)).map(e => (dir === '.' ? e.name : `${dir}/${e.name}`))
  } catch { return [] }
}

function nice(p: string): string { return p.startsWith(HOME + '/') ? '~' + p.slice(HOME.length) : p }

// Every decision this guard makes gets one line on disk. Without this, the night it
// silently approved a delete was guesswork for an hour. `$.fs` has no append, so read
// the tail back and rewrite it, capped so it cannot grow without limit.
function auditPath(): string { return `${HOME}/.local/state/delete-guard.log` }
const AUDIT_LINES = 300

async function audit(
  $: EngineInterface,
  row: { cmd: string; approver: string; total: number; decision: string },
): Promise<void> {
  try {
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19)
    const line = [stamp, row.decision.toUpperCase(), `approver=${row.approver}`,
      `files=${row.total}`, row.cmd.replace(/\s+/g, ' ').slice(0, 200)].join('\t')
    let prev = ''
    try { prev = await $.fs.read(auditPath()) } catch { /* first time */ }
    const kept = (prev ? prev.split('\n').filter(Boolean) : []).slice(-(AUDIT_LINES - 1))
    await $.fs.write(auditPath(), [...kept, line].join('\n') + '\n')
  } catch { /* logging must never block the guard */ }
}

export const register: Register = on => {
  on('tool.check', { tool: 'Bash' }, async ($, e, next) => {
    const cmd = String((e.input as { command?: string })?.command ?? '')
    if (!/\b(rm|rmdir|unlink|shred|gio|trash|trash-put|find|rsync|git)\b/.test(cmd)) return next(e)

    // Fail safe, never silent: with no home folder the guard cannot tell what a `~/...`
    // path means, so it must refuse rather than wave the command through.
    await ensureHome($)
    if (!HOME) {
      return {
        decision: 'deny' as const,
        reason: 'delete-guard: could not read your HOME, so it cannot tell what this would '
          + 'delete. Refusing rather than guessing. Unset HOME is the usual cause.',
      }
    }

    const notes: string[] = []
    const targets: Target[] = []
    const budget = { n: MAX_COUNT }

    for (const seg of splitSegments(cmd)) {
      const s = seg.replace(/^(\w+=\S+\s+)+/, '')        // drop leading VAR=value
      // commands run on the other PC: can't look inside, so just say so
      if (/^ssh\s/.test(s) && /\b(rm|rmdir|unlink|shred|gio\s+(trash|remove)|-delete|--delete)\b/.test(s)) {
        notes.push(`On the other PC: ${s.length > 160 ? s.slice(0, 160) + '…' : s}`); continue
      }
      if (/^find\s/.test(s) && /\s-delete\b|-exec\s+rm\b/.test(s)) { notes.push(`"find" will delete every match of: ${s.slice(0, 160)}`); continue }
      if (/^rsync\s/.test(s) && /--delete/.test(s)) { notes.push(`rsync with --delete removes files in the destination that are not in the source: ${s.slice(0, 160)}`); continue }
      if (/^git\s+(clean\s+-\S*f|reset\s+--hard|checkout\s+--\s|restore\s)/.test(s)) { notes.push(`git will throw away uncommitted changes: ${s.slice(0, 160)}`); continue }

      const verb = VERBS.find(([re]) => re.test(s + ' '))
      if (!verb) continue
      const w = words(s)
      let i = w[0] === 'sudo' ? 2 : 1
      if (w[0] === 'gio' || (w[0] === 'sudo' && w[1] === 'gio')) i++
      let endOfFlags = false
      for (; i < w.length; i++) {
        const a = w[i] ?? ""
        if (!endOfFlags && a === '--') { endOfFlags = true; continue }
        if (!endOfFlags && a.startsWith('-')) continue
        if (/^[0-9]*[<>]/.test(a)) break                // redirection
        for (const p of await resolveArg($, a)) {
          if (SCRATCH.test(p)) continue
          let st
          try { st = await $.fs.stat(p) } catch { continue }   // nothing there: nothing to lose
          if (st.kind === 'dir') {
            const n = await countDir($, p, budget)
            targets.push({ path: p, count: n, lines: [`${nice(p)}/  (folder, ${n >= MAX_COUNT ? MAX_COUNT + '+' : n} file${n === 1 ? '' : 's'} inside)`] })
          } else {
            const kb = st.size >= 1e6 ? `${(st.size / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(st.size / 1e3))} KB`
            targets.push({ path: p, count: 1, lines: [`${nice(p)}  (${kb})`] })
          }
        }
      }
    }

    if (!targets.length && !notes.length) return next(e)

    const total = targets.reduce((a, t) => a + t.count, 0)
    const shown = targets.slice(0, MAX_SHOW).flatMap(t => t.lines)
    const more = targets.length > MAX_SHOW ? [`…and ${targets.length - MAX_SHOW} more`] : []
    const head = targets.length
      ? `Delete guard: this command will remove ${total} file${total === 1 ? '' : 's'}:`
      : 'Delete guard: this command can remove files:'
    const reason = [head, ...shown, ...more, ...notes].join('\n')

    // Who will actually answer an 'ask'? The engine sets this before any hook runs:
    // 'person' = a dialog the owner sees; 'host' = a program's permission callback
    // (in auto mode, the classifier); absent = nobody can be asked.
    //
    // Found 2026-11-30: `rm -rf ~/mulligan-test` was removed with no prompt. The guard
    // had returned 'ask' correctly, but the approver was not a person, so the question
    // was answered automatically and the owner never saw it. An 'ask' that nobody human
    // reads is the same as an 'allow', which is the one thing this mod exists to prevent.
    //
    // So: ask only when a person is really there. Otherwise DENY, and tell Claude to put
    // the list to the owner in plain words and try again after they say yes. A deny cannot
    // be auto-approved, so the owner's rule - "confirm every delete" - holds in every mode.
    // 2026-11-30, second attempt. The first fix assumed 'ask' was being swallowed because
    // the approver was not a person. The audit log disproved that: approver=person, files=2,
    // decision=ASK - and the folder was still deleted with nothing shown to the owner.
    // So 'ask' does not reliably reach them here whatever the approver says.
    //
    // DENY is the only verdict that cannot be answered by anything but a new command. The
    // reason text comes back to Claude, which then puts the list to the owner in chat and
    // runs the delete again only after a yes. One extra round trip per delete is the price
    // of the owner's actual rule - "confirm every single time" - being real instead of
    // written down. Scratch paths (/tmp/claude-*) and missing paths never get here.
    const approver = (e as { approver?: 'host' | 'person' }).approver

    // The escape hatch, and the only one: the OWNER types /ok-delete. That grants exactly one
    // delete, for five minutes, and is consumed on use. Claude cannot grant it to itself -
    // it has no way to type a slash command - so the yes is always a real human keystroke.
    const now = await $.clock.now()
    const grant = (await $.store.get('oneshot')) as { until?: number } | null | undefined
    if (grant?.until && now < grant.until) {
      await $.store.set('oneshot', null)
      await audit($, { cmd, approver: approver ?? 'none', total, decision: 'allow-one-shot' })
      $.ui.toast(`Delete approved by /ok-delete: ${total} file(s)`)
      return next(e)
    }

    await audit($, { cmd, approver: approver ?? 'none', total, decision: 'deny' })

    return {
      decision: 'deny' as const,
      reason: [
        reason,
        '',
        `[delete-guard] REFUSED. A permission dialog does not reliably reach the owner here`,
        `(approver reported: ${approver ?? 'none'}), so nothing gets deleted on their behalf.`,
        '',
        'Put the exact list above to the owner in plain words, in your reply, and ask them to',
        'type  /ok-delete  which grants exactly one delete for five minutes. Then run this same',
        'command again. Saying "yes" in chat is NOT enough on its own - you cannot grant it for',
        'them, and that is the point.',
        'Do NOT work around this guard with a different command, a script, python, or ssh.',
      ].join('\n'),
    }
  }).catch(($, e, next) => next(e))   // if the guard itself breaks, fall back to the normal permission check

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    $.command.register({
      name: 'ok-delete',
      description: 'Allow Claude ONE delete in the next 5 minutes',
    })
    await $.store.set('oneshot', null)   // a grant never survives into a new session
    return r
  })

  on('command.run', { command: 'ok-delete' }, async ($, e) => {
    const arg = String((e as { args?: string }).args ?? '').trim().toLowerCase()
    if (arg === 'cancel' || arg === 'off') {
      await $.store.set('oneshot', null)
      return { text: 'Cancelled. Nothing is approved to delete.' }
    }
    const now = await $.clock.now()
    const mins = 5
    await $.store.set('oneshot', { until: now + mins * 60_000 })
    return {
      text: [
        `**One delete approved**, for the next ${mins} minutes, then it expires by itself.`,
        '',
        'It covers exactly one command and is used up the moment Claude deletes something.',
        'A second delete needs a second `/ok-delete`.',
        '',
        'Changed your mind? `/ok-delete cancel`.',
      ].join('\n'),
    }
  })
}
