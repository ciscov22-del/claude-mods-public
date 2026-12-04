import type { EngineInterface, Register } from 'claude-code'

// cache-watch: catch two silent token-burners.
//
// Seen in a real session: hundreds of replies with zero full cache rewrites, then the chat quietly
// fell back to a different model mid-session. From then on nearly every turn rewrote the whole
// prompt cache (140k-460k tokens each) and the 5-hour cap went in under two hours. Nothing on
// screen showed it happening.
//
// 1. Model swap: the model that answers changes mid-session -> chime + toast: /clear.
// 2. Full rewrite: a turn writes > 50k to the cache AND writes more than it read -> toast.
// /cache shows the last turn's numbers.

const REWRITE = 50_000
const CHIME = '/.local/bin/claude-needs-you'   // optional: any executable you like at ~/.local/bin/claude-needs-you plays a sound; missing = toast only

let firstModel: string | undefined
let warnedModel = false
let last = ''

async function chime($: EngineInterface): Promise<void> {
  try {
    const home = await $.env.get('HOME')
    if (home) await $.process.run([`${home}${CHIME}`], { timeoutMs: 10_000 })
  } catch { /* never break a turn over a sound */ }
}

const k = (n: number) => `${Math.round(n / 1000)}k`


export const register: Register = on => {
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    try {
      if (e.agentId || !e.usage) return r          // subagents have their own cache; ignore
      const u = e.usage
      const read = u.cache_read_input_tokens, wrote = u.cache_creation_input_tokens
      const hit = read + wrote > 0 ? Math.round((100 * read) / (read + wrote)) : 0
      last = `model ${u.model} · cache read ${k(read)} · wrote ${k(wrote)} · hit ${hit}%`

      if (u.model && u.model !== '<synthetic>') {
        if (!firstModel) firstModel = u.model
        else if (u.model !== firstModel && !warnedModel) {
          warnedModel = true
          $.ui.toast(`Model changed: ${firstModel} -> ${u.model}. This chat may keep rewriting its cache. Type /clear when you can.`)
          await chime($)
        }
      }
      if (wrote > REWRITE && wrote > read) {
        $.ui.toast(`Cache rewrite: ${k(wrote)} tokens paid in full this turn (read only ${k(read)}). If this repeats, /clear.`)
        await chime($)
      }
    } catch { /* the alarm must never break the turn it rides on */ }
    return r
  }).catch(async ($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    firstModel = undefined; warnedModel = false
    $.command.register({ name: 'cache', description: 'Show the last turn’s model and prompt-cache numbers' })
    return r
  })

  on('command.run', { command: 'cache' }, async () => ({
    text: last ? `Last turn: ${last}` : 'No turn finished yet in this session.',
  }))
}
