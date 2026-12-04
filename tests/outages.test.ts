import { describe, expect, it } from 'vitest'
import { FAILURE_SHOWN_MS, ModelOutages, isModelUnavailable, outageContext } from '../src/host/outages.ts'
import type { Outage } from '../src/host/outages.ts'
import type { ChildModel } from '../src/shared/settings.ts'

const MODELS: ChildModel[] = [
  { provider: 'ds', model: 'pro', reasoningEfforts: [] },
  { provider: 'ds', model: 'flash', reasoningEfforts: [] },
]
const outage = (child: string, model = 'ds/pro', parent = 'p1'): Outage => ({
  child, parent, model, at: 1, failure: { code: 'QUOTA', status: 402, message: 'Insufficient Balance' },
})

describe('isModelUnavailable', () => {
  it('takes an exhausted quota or balance and a rate limit, and nothing else', () => {
    for (const code of ['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT']) expect(isModelUnavailable({ code, message: '' }), code).toBe(true)
    expect(isModelUnavailable({ code: 'PI_AI_ERROR', status: 402, message: 'Payment Required' })).toBe(true)
    for (const code of ['SERVER', 'TIMEOUT', 'AUTH', 'CONTEXT_WINDOW_EXCEEDED']) expect(isModelUnavailable({ code, message: '' }), code).toBe(false)
    expect(isModelUnavailable(undefined)).toBe(false)
  })
})

describe('ModelOutages', () => {
  it('keeps what waits per parent, and the models that refused a child until it finishes a turn', () => {
    const outages = new ModelOutages()
    outages.record(outage('c1'))
    outages.record(outage('c2', 'ds/flash', 'p2'))
    expect(outages.pendingFor('p1').map(item => item.child)).toEqual(['c1'])
    outages.resolve('c1')
    expect(outages.pendingFor('p1')).toEqual([])
    expect([...outages.refused('c1')]).toEqual(['ds/pro'])
    outages.record(outage('c1', 'ds/flash'))
    expect([...outages.refused('c1')]).toEqual(['ds/pro', 'ds/flash'])
    outages.finished('c1')
    expect(outages.get('c1')).toBeUndefined()
    expect([...outages.refused('c1')]).toEqual([])
    expect(outages.runsOn('c1')).toBeUndefined()
    outages.switched('c1', 'ds/flash')
    expect(outages.runsOn('c1')).toBe('ds/flash')
  })
})

describe('other errors', () => {
  // What dsh-agy-link said on a real Desktop: a used-up quota under a code of its own.
  const POOL = { code: 'AGY_ERROR', message: 'All Antigravity accounts are unavailable: no account can serve google right now (1 quota-exhausted) (earliest reset in 540040s). Add an account, wait for the quota reset, or run /agy clear-cooldown to override the current quota snapshot.' }
  const failed = (child: string, at = 1): Outage => ({ ...outage(child, 'agy/gemini'), failure: POOL, at })

  it('reach the parent word for word, to be looked up and not guessed at', () => {
    const text = outageContext([failed('c1')], MODELS, () => new Set())
    expect(text).toMatch(/^# Subagents that failed\n/u)
    expect(text).toContain(`- Subagent c1, on agy/gemini: AGY_ERROR: ${POOL.message}`)
    expect(text).toContain('never put a guess in its place')
    expect(text).toContain('have its exact words searched on the web, without anything private in them')
    expect(text).toContain('move it with `switch_child_model` when the fault lies with its model')
    expect(text).toContain('say that it failed and why')
    expect(outageContext([failed('c1')], [], () => new Set())).not.toContain('switch_child_model')
    const both = outageContext([failed('c1'), outage('c2')], MODELS, () => new Set(['ds/pro']))
    expect(both.match(/^# .+$/gmu)).toEqual(['# Subagents stopped by their model', '# Subagents that failed'])
  })

  it('do not count as a refusal, and are shown for a day', () => {
    const outages = new ModelOutages()
    outages.record(failed('c1', 1000))
    outages.record({ ...outage('c2'), at: 1000 })
    expect([...outages.refused('c1')]).toEqual([])
    expect(outages.pendingFor('p1', 1000 + FAILURE_SHOWN_MS).map(item => item.child)).toEqual(['c1', 'c2'])
    expect(outages.pendingFor('p1', 1001 + FAILURE_SHOWN_MS).map(item => item.child)).toEqual(['c2'])
  })
})

describe('outageContext', () => {
  it('names the stopped child, why, and the models left, and asks before forcing one', () => {
    const long = { ...outage('c1'), failure: { code: 'QUOTA', message: 'x'.repeat(2000) } }
    const text = outageContext([long], MODELS, () => new Set(['ds/pro']))
    expect(text).toMatch(/^# Subagents stopped by their model\n/u)
    expect(text).toContain('(QUOTA: ' + 'x'.repeat(1500) + '…)')
    expect(text).toContain('to whichever of ds/flash the model notes')
    expect(text).toContain('ask your user first, and switch only with their permission')
    expect(outageContext([outage('c1')], MODELS, () => new Set(['ds/pro', 'ds/flash']))).toContain('Every listed model has refused it')
    expect(outageContext([], MODELS, () => new Set())).toBe('')
  })
})
