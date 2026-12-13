// A model its account doesn't offer (HI-3655): agy runs its own default for a model `agy models` doesn't list, ignoring
// --model and --effort, and names the model it runs only by its display name. Combwork takes that name to an id through
// the account's catalogue (one exact match only), so HI-2609's switch marks it, and says "not offered by this account"
// only for a CLI whose catalogue lists every model it runs, from a catalogue that CLI gave.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { catalogIdOfName, modelSwitched, notOfferedBy } from '../src/shared/models'
import { providerDescriptor } from '../src/shared/providers'
import type { AgentInstallInfo, ModelCatalog } from '../src/shared/types'
import { sessions } from '../src/main/sessions'
import { providerService } from '../src/main/providerService'
import * as events from '../src/main/events'
import { antigravity } from '../src/main/providers/antigravity/adapter'
import { agyStatusDetails } from '../src/main/providers/antigravity/status'

type Info = Pick<AgentInstallInfo, 'catalog' | 'configuredEffort' | 'observedEfforts' | 'defaultModel'>
const info = (models: ModelCatalog['models']): Info => ({ catalog: { source: 'cli', version: '1.5.30', models, at: '' } })
/** agy 1.5.30's `agy models` for the PC's account (HI-3651). */
const AGY = info([
  { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { value: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { value: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' }
])
const own = (model: string) => ({ model, own: true as const })

describe('not offered by this account (notOfferedBy, HI-3655)', () => {
  it("says so only for a CLI whose catalogue is complete: Antigravity's, not Claude Code's or Codex's", () => {
    expect(providerDescriptor('antigravity').capabilities.models?.catalogComplete).toBe(true)
    expect(providerDescriptor('claude-code').capabilities.models?.catalogComplete).toBeUndefined()
    expect(notOfferedBy('antigravity', AGY, 'gemini-3.8-flash-low')).toBe(true)
    // Claude Code runs pinned ids its catalogue doesn't list: never called unavailable.
    expect(notOfferedBy('claude-code', info([{ value: 'opus', label: 'Opus', resolved: 'claude-opus-5-5' }]), 'claude-opus-4-6')).toBe(false)
    expect(notOfferedBy('codex', info([{ value: 'gpt-6-astra', label: 'GPT-6 Astra' }]), 'gpt-6-luna')).toBe(false)
  })

  it("is never said for Codex, Copilot or OpenCode, which refuse an unlisted model or run ones the catalogue leaves out (HI-3662)", () => {
    for (const id of ['codex', 'copilot', 'opencode'] as const) expect(providerDescriptor(id).capabilities.models?.catalogComplete).toBeUndefined()
    // Codex 0.177.4 hides gpt-5.6-sol from its listing (left out of the catalogue) and runs it.
    expect(notOfferedBy('codex', info([{ value: 'gpt-6-astra', label: 'GPT-6 Astra' }]), 'gpt-5.6-sol')).toBe(false)
    expect(notOfferedBy('copilot', info([{ value: 'auto', label: 'Auto' }]), 'gpt-9-nonexistent')).toBe(false)
    expect(notOfferedBy('opencode', info([{ value: 'basalt/gemma4-12b', label: 'Gemma 4 12B' }]), 'basalt/not-a-model')).toBe(false)
  })

  it('needs a catalogue the CLI gave, with models: none read, a failed read or an empty one says nothing', () => {
    expect(notOfferedBy('antigravity', null, 'gemini-3.8-flash-low')).toBe(false)
    expect(notOfferedBy('antigravity', {}, 'gemini-3.8-flash-low')).toBe(false)
    expect(notOfferedBy('antigravity', { catalog: null }, 'gemini-3.8-flash-low')).toBe(false)
    expect(notOfferedBy('antigravity', info([]), 'gemini-3.8-flash-low')).toBe(false)
  })

  it('is false for a model the catalogue lists (any case), and for no model chosen', () => {
    expect(notOfferedBy('antigravity', AGY, 'gemini-4-hydrogen-low')).toBe(false)
    expect(notOfferedBy('antigravity', AGY, 'Gemini-4-Hydrogen-Low')).toBe(false)
    expect(notOfferedBy('antigravity', AGY, '')).toBe(false)
    expect(notOfferedBy('antigravity', AGY, null)).toBe(false)
  })
})

describe("a model named only by its display name (catalogIdOfName, HI-3655)", () => {
  it("is its id when one model has that exact label, and nothing otherwise", () => {
    expect(catalogIdOfName(AGY, 'Gemini 4 Hydrogen (High)')).toBe('gemini-4-hydrogen-high')
    expect(catalogIdOfName(AGY, ' Gemini 4 Hydrogen (Low) ')).toBe('gemini-4-hydrogen-low')
    // Never matched loosely: another case, a part of a name, or a name no model has.
    expect(catalogIdOfName(AGY, 'gemini 4 hydrogen (high)')).toBeNull()
    expect(catalogIdOfName(AGY, 'Gemini 4 Hydrogen')).toBeNull()
    expect(catalogIdOfName(AGY, 'Gemini 3.8 Flash (Low)')).toBeNull()
    expect(catalogIdOfName(null, 'Gemini 4 Hydrogen (High)')).toBeNull()
    expect(catalogIdOfName(AGY, '')).toBeNull()
  })

  it('is nothing when two models share the name, and the one id when its entries are the same model', () => {
    expect(catalogIdOfName(info([{ value: 'gpt-6-astra', label: 'GPT-6' }, { value: 'gpt-6-luna', label: 'GPT-6' }]), 'GPT-6')).toBeNull()
    expect(catalogIdOfName(info([{ value: 'opus', label: 'Opus 5.5', resolved: 'claude-opus-5-5' }, { value: 'claude-opus-5-5', label: 'Opus 5.5' }]), 'Opus 5.5')).toBe('claude-opus-5-5')
  })
})

describe('a switch to a model the account does not offer (modelSwitched, HI-3655)', () => {
  it('is marked notOffered only where notOfferedBy says so', () => {
    expect(modelSwitched('antigravity', own('gemini-3.8-flash-low'), 'gemini-4-hydrogen-high', AGY)).toEqual({ launched: 'gemini-3.8-flash-low', running: 'gemini-4-hydrogen-high', notOffered: true })
    // Listed, and switched all the same: HI-2609's switch, a restart may bring it back.
    expect(modelSwitched('antigravity', own('gemini-4-hydrogen-low'), 'gemini-4-hydrogen-high', AGY)).toEqual({ launched: 'gemini-4-hydrogen-low', running: 'gemini-4-hydrogen-high' })
    expect(modelSwitched('antigravity', own('gemini-3.8-flash-low'), 'gemini-4-hydrogen-high', null)).toEqual({ launched: 'gemini-3.8-flash-low', running: 'gemini-4-hydrogen-high' })
    expect(modelSwitched('codex', own('gpt-6-astra'), 'gpt-6-luna', info([{ value: 'gpt-6-luna', label: 'GPT-6 Luna' }]))).toEqual({ launched: 'gpt-6-astra', running: 'gpt-6-luna' })
  })
})

// The real SessionManager, an Antigravity agent's live state made by hand (as codexRateLimitNudge.test.ts).
const project = 'C:/fake-ws/alpha'
const id = 'g1'
const key = `${project.toLowerCase()}#${id}`
type Entry = Record<string, unknown> & { state: Record<string, unknown> }
const live = (sessions as unknown as { live: Map<string, Entry> }).live
const internals = sessions as unknown as { applyDetails(l: Entry, d: ReturnType<typeof agyStatusDetails>): void }

function running(model: string): Entry {
  const e: Entry = { state: { projectPath: project, agentId: id, agentName: 'Gem', runId: 'run1', status: 'ready', open: [], provider: 'antigravity', startedAt: '2026-12-13T04:25:00.000Z', launchedWith: { model, effort: 'low', own: true } }, adapter: antigravity }
  live.set(key, e)
  return e
}
/** agy's status line naming the model it runs (1.5.30's shape, statusline-antigravity-1.5.0.jsonl's fields). */
const status = (name: string, effort: string) => agyStatusDetails({ model: { id: name, display_name: name, effort } })

describe("an Antigravity agent's status line naming another model (HI-3655)", () => {
  afterEach(() => {
    live.delete(key)
    vi.restoreAllMocks()
  })

  it('a model its account no longer lists: marked as a switch, not offered, and told once with what to do', () => {
    vi.spyOn(providerService, 'info').mockReturnValue(AGY as never)
    const told = vi.spyOn(events, 'toast').mockImplementation(() => ({}) as never)
    const e = running('gemini-3.8-flash-low')
    internals.applyDetails(e, status('Gemini 4 Hydrogen (High)', 'high'))
    expect(e.state.modelSwitch).toMatchObject({ launched: 'gemini-3.8-flash-low', running: 'gemini-4-hydrogen-high', notOffered: true })
    expect(told).toHaveBeenCalledTimes(1)
    expect(String(told.mock.calls[0][1])).toMatch(/Gem runs another model/)
    expect(String(told.mock.calls[0][2])).toBe("Gemini 3.8 Flash Low isn't offered by this account: Antigravity runs Gemini 4 Hydrogen (High) instead. Choose another model for its connection in Agent Settings.")
    // The same report again: the same switch, not told again.
    const was = e.state.modelSwitch
    internals.applyDetails(e, status('Gemini 4 Hydrogen (High)', 'high'))
    expect(e.state.modelSwitch).toBe(was)
    expect(told).toHaveBeenCalledTimes(1)
  })

  it('its own model, by name: no switch', () => {
    vi.spyOn(providerService, 'info').mockReturnValue(AGY as never)
    const told = vi.spyOn(events, 'toast').mockImplementation(() => ({}) as never)
    const e = running('gemini-4-hydrogen-low')
    internals.applyDetails(e, status('Gemini 4 Hydrogen (Low)', 'low'))
    expect(e.state.modelSwitch).toBeUndefined()
    expect(e.state.modelName).toBe('Gemini 4 Hydrogen (Low)')
    expect(told).not.toHaveBeenCalled()
  })

  it('a name the catalogue lacks, or shares between two models, or no catalogue read: decides nothing', () => {
    const told = vi.spyOn(events, 'toast').mockImplementation(() => ({}) as never)
    const spy = vi.spyOn(providerService, 'info').mockReturnValue(AGY as never)
    const e = running('gemini-4-hydrogen-low')
    internals.applyDetails(e, status('Gemini 5 Helium (High)', 'high'))
    expect(e.state.modelSwitch).toBeUndefined()
    spy.mockReturnValue(info([{ value: 'gemini-4-hydrogen-high', label: 'Gemini 4' }, { value: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4' }]) as never)
    internals.applyDetails(e, status('Gemini 4', 'high'))
    expect(e.state.modelSwitch).toBeUndefined()
    spy.mockReturnValue({} as never)
    internals.applyDetails(e, status('Gemini 4 Hydrogen (High)', 'high'))
    expect(e.state.modelSwitch).toBeUndefined()
    expect(told).not.toHaveBeenCalled()
  })
})
