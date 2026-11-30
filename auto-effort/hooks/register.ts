import type { EngineInterface, ModelEffort, Register } from 'claude-code'

// auto-effort (2026-11-29): spend less thinking on easy messages and more on hard ones.
// Each prompt is sorted into low / medium / high, and that level is applied to the
// model requests of the main loop only (subagents keep whatever they were given).
// /effort-auto turns it off and on and says what the last message scored.

type Level = Exclude<ModelEffort, 'xhigh' | 'max'>

const HEAVY = /\b(why|debug|diagnose|root cause|troubleshoot|figure out|look into|investigate|research|compare|analy[sz]e|design|architect|plan out|refactor|optimi[sz]e|algorithm|trade.?offs?|security|vulnerab|exploit|race condition|memory leak|stack trace|segfault|crash(ed|ing)?|traceback|regression|broken|not working|doesn'?t work|won'?t (start|boot|work)|fails?|failing|error|bug|workaround|best way|pros and cons|which (one )?should|strategy|migrate|rewrite|from scratch|step by step)\b/i

const LIGHT = /^(?:please\s+)?(?:can you\s+|could you\s+|go ahead and\s+)?(open|show|list|display|print|cat|head|tail|screenshot|take a (?:screenshot|picture)|run|start|stop|close|quit|kill|eject|unmount|mount|play|pause|resume|mute|copy|move|rename|touch|mkdir|cd|ls|check|look at|read|undo|redo|turn (?:it )?(?:on|off)|set|switch|toggle|clear|refresh|reload|restart|what time|what'?s the time|where is|how many|is it|are they|did it|has it)\b/i

// bare acknowledgements: keep whatever the last real message scored
const ACK = /^(?:ok(?:ay)?|k|yes|yep|yeah|yup|sure|no|nope|thanks?|thank you|ty|got it|roger(?: that)?|copy(?: that)?|10[-. ]?4|ten[- ]four|affirmative|do it|go ahead|proceed|continue|carry on|sounds good|perfect|great|nice|cool|please do|send it)[\s.!,]*$/i

const CODEISH = /```|\n\s{4,}\S|\bat [\w$.]+\(.*:\d+:\d+\)|Traceback \(most recent/

function classify(text: string, previous: Level): Level {
  const t = text.trim()
  if (!t) return previous
  if (ACK.test(t)) return previous
  if (HEAVY.test(t) || CODEISH.test(t)) return 'high'
  if (t.length > 420) return 'high'
  const questions = (t.match(/\?/g) ?? []).length
  if (questions >= 3) return 'high'
  if (LIGHT.test(t) && t.length < 140 && questions <= 1) return 'low'
  if (t.length < 60 && questions <= 1) return 'low'
  return 'medium'
}

type Memo = { level: Level; why: string; at: number }

let current: Level = 'medium'
let last: Memo | null = null

async function enabled($: EngineInterface): Promise<boolean> {
  return (await $.store.get('off')) !== true
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    $.command.register({
      name: 'effort-auto',
      description: 'Turn automatic thinking-effort on or off, and show the last level picked',
    })
    return r
  })

  on('command.run', { command: 'effort-auto' }, async ($, e) => {
    const arg = String((e as { args?: string }).args ?? '').trim().toLowerCase()
    const isOn = await enabled($)
    if (arg === 'on' || arg === 'off') {
      await $.store.set('off', arg === 'off')
      return { text: arg === 'on' ? 'Automatic effort is on.' : 'Automatic effort is off; the level you set in /model is used.' }
    }
    const lastLine = last
      ? `Last message scored **${last.level}** (${last.why}).`
      : 'No message scored yet this session.'
    return {
      text: [
        `Automatic effort is **${isOn ? 'on' : 'off'}**.`,
        lastLine,
        '',
        'low = quick jobs (open this, show me that) · medium = normal work · high = hard problems (why is this broken, compare these, design that)',
        'Type `/effort-auto off` to stop it, `/effort-auto on` to start it again.',
      ].join('\n'),
    }
  })

  on('prompt.submit', async ($, e, next) => {
    const text = String((e as { text?: string }).text ?? '')
    if (!text.startsWith('/')) {
      const before = current
      current = classify(text, before)
      last = {
        level: current,
        why: ACK.test(text.trim()) ? 'short reply, kept the level before it' : `${text.trim().length} characters`,
        at: await $.clock.now(),
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    const ev = e as { agentId?: string; effort?: ModelEffort }
    if (ev.agentId !== undefined) return yield* next(e)      // subagents keep their own
    if (!(await enabled($))) return yield* next(e)
    if (current === 'medium') return yield* next(e)          // leave the default alone
    return yield* next({ ...e, effort: current })
  }).catch(async function* ($, e, next) { return yield* next(e) })
}
