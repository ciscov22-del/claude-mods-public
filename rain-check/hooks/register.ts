import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

// rain-check (2026-11-29): when a Claude plan window (5-hour or weekly) is used up, a typed message is
// held instead of failing, and sent by itself a minute after the window resets. Kept in $.store so it
// survives a restart. /rain-check shows what is waiting; "/rain-check clear" drops it.

type Held = { text: string; heldAt: number; sendAt: number }
const KEY = 'held'
let last: SessionRateLimit[] = []
let lastPrompt = ''

async function heldList($: EngineInterface): Promise<Held[]> {
  const v = await $.store.get(KEY)
  return Array.isArray(v) ? (v as Held[]) : []
}

function fullWindow(limits: SessionRateLimit[], now: number): number | undefined {
  // returns when the latest full window resets, if any window is at 100%
  let at: number | undefined
  for (const l of limits) {
    if (l.percentUsed < 100 || !l.resetsAt) continue
    const t = Date.parse(l.resetsAt)
    if (!Number.isNaN(t) && t > now && (at === undefined || t > at)) at = t
  }
  return at
}

function clock(t: number): string {
  const d = new Date(t); let h = d.getHours(); const m = d.getMinutes(); const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  return `${t - Date.now() > 20 * 3600e3 ? days[d.getDay()] + ' ' : ''}${h}:${String(m).padStart(2, '0')} ${ap}`
}

async function hold($: EngineInterface, text: string, sendAt: number) {
  const list = await heldList($)
  list.push({ text, heldAt: await $.clock.now(), sendAt: sendAt + 60_000 })
  await $.store.set(KEY, list)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    $.command.register({ name: 'rain-check', description: 'Show (or "clear") messages held until the Claude limit resets' })
    $.clock.every(60_000, async () => {
      const list = await heldList($)
      if (!list.length) return
      const now = await $.clock.now()
      const due = list.filter(h => h.sendAt <= now)
      if (!due.length) return
      await $.store.set(KEY, list.filter(h => h.sendAt > now))
      for (const h of due) {
        $.ui.toast('Rain check: the Claude limit reset, sending your held message now')
        await $.prompt.submit({ text: h.text, asUser: true })
      }
    })
    return r
  })

  on('session.measure', ($, e, next) => { if (e.rateLimits.length) last = e.rateLimits; return next(e) })

  on('command.run', { command: 'rain-check' }, async ($, e) => {
    const args = e.args.trim()
    const list = await heldList($)
    if (args === 'clear') { await $.store.set(KEY, []); return { text: `Dropped ${list.length} held message(s).` } }
    if (!list.length) return { text: 'Nothing is waiting.' }
    return { text: list.map(h => `• sends ${clock(h.sendAt)}: ${h.text.slice(0, 80)}`).join('\n') }
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || e.origin?.kind === 'plugin') return next(e)
    const now = await $.clock.now()
    let limits = last
    try { const u = await $.session.usage(); if (u.rateLimits.length) limits = u.rateLimits } catch { /* keep cached */ }
    const at = fullWindow(limits, now)
    if (at === undefined) { lastPrompt = e.text; return next(e) }
    await hold($, e.text, at)
    return { drop: `Claude's usage limit is used up. Rain check: your message is saved and will send itself at about ${clock(at + 60_000)}.` }
  }).catch(($, e, next) => next(e))

  // the limit was hit in the middle of a turn: hold the prompt that started it
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.reason === 'error' && !e.agentId && /limit|rate.?limit|usage/i.test(e.answer) && lastPrompt) {
      const now = await $.clock.now()
      const at = fullWindow(last, now) ?? now + 60 * 60_000
      await hold($, lastPrompt, at)
      $.ui.toast(`Rain check: limit reached. Your last message will be sent again at about ${clock(at + 60_000)}.`)
      lastPrompt = ''
    }
    return r
  })
}
