import type { EngineInterface, Register } from 'claude-code'

// catchup - puts your list of unfinished work into every session's system prompt, so a fresh
// session already knows what is outstanding instead of starting blind.
//
// It reads a plain Markdown file, OPEN.md:
//
//   - [ ] something still to do
//   - [~] something waiting on someone else
//   - [x] done  (ignored - sweep these out yourself when you like)
//
// Only the live items are injected, capped, so the always-loaded prompt cannot creep.
// `/open` shows the list on demand; `/open off` stops it loading.
//
// Where it looks, first hit wins:
//   1. OPEN.md in the session's project root  (a per-project to-do list)
//   2. $HOME/.claude/OPEN.md                  (one list for everything)

const MAX_ITEMS = 40

const HOWTO = [
  '`[ ]` still to do - `[~]` waiting on something outside our control.',
  '',
  'This list is the source of truth for outstanding work. Keep it current as things change,',
  'not afterwards: add a line when new work appears, and mark an item `[x]` once it is really',
  'done and verified. If a task is not in this file, treat it as not remembered.',
].join('\n')

function liveItems(text: string): string[] {
  const out: string[] = []
  for (const line of text.split('\n')) {
    if (/^\s*- \[[ ~]\]/.test(line)) out.push(line.trim())
  }
  return out
}

/** Find OPEN.md without assuming anything about whose machine this is. */
async function findOpen($: EngineInterface): Promise<{ path: string; text: string } | null> {
  const candidates: string[] = []
  try { candidates.push(`${await $.session.root()}/OPEN.md`) } catch { /* no root */ }
  const home = await $.env.get('HOME')
  if (home) candidates.push(`${home}/.claude/OPEN.md`)
  for (const path of candidates) {
    try {
      const text: string = await $.fs.read(path)
      if (typeof text === 'string') return { path, text }
    } catch { /* try the next one */ }
  }
  return null
}

export const register: Register = on => {
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    try {
      if ((await $.store.get('off')) === true) return r
      const found = await findOpen($)
      if (!found) return r
      const items = liveItems(found.text)
      if (!items.length) return r
      const shown = items.slice(0, MAX_ITEMS)
      const extra = items.length - shown.length
      const body = [
        `Unfinished work, read from ${found.path} at the start of this session:`,
        '',
        ...shown,
        ...(extra > 0 ? [`- ...and ${extra} more in that file`] : []),
        '',
        HOWTO,
      ].join('\n')
      return {
        ...r,
        sections: [...r.sections, { id: 'catchup:open', text: body, scope: 'session' as const }],
      }
    } catch {
      return r // no OPEN.md, or unreadable: say nothing rather than break the prompt
    }
  }).catch(async ($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    $.command.register({ name: 'open', description: 'Show what is still unfinished' })
    try {
      const found = await findOpen($)
      if (found) {
        const items = liveItems(found.text)
        const waiting = items.filter(l => l.includes('[~]')).length
        if (items.length) $.ui.status(`${items.length} open · ${waiting} waiting`)
      }
    } catch { /* nothing to show */ }
    return r
  })

  on('command.run', { command: 'open' }, async ($, e) => {
    const arg = String((e as { args?: string }).args ?? '').trim().toLowerCase()
    if (arg === 'on' || arg === 'off') {
      await $.store.set('off', arg === 'off')
      return {
        text: arg === 'on'
          ? 'Open items will load at the start of each session.'
          : 'Open items will no longer load automatically. `/open on` to resume.',
      }
    }
    const found = await findOpen($)
    if (!found) {
      const home = (await $.env.get('HOME')) ?? '~'
      return {
        text: [
          'No OPEN.md found. Create one in either place and it will load every session:',
          '',
          '  - `OPEN.md` in this project, for a per-project list',
          `  - \`${home}/.claude/OPEN.md\`, for one list across everything`,
          '',
          'Format: `- [ ] to do`, `- [~] waiting on something`, `- [x] done`.',
        ].join('\n'),
      }
    }
    const items = liveItems(found.text)
    if (!items.length) return { text: `Nothing open in ${found.path}.` }
    return {
      text: [
        `**${items.length} open item${items.length === 1 ? '' : 's'}** — ${found.path}`,
        '',
        ...items,
      ].join('\n'),
    }
  })
}
