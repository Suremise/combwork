import type { TextPart } from './advanced'
import { msg, tr } from './i18n'
import type { PlanLimit } from './types'

/**
 * A reset time as a CLI reports it, as ISO (HI-2734): an ISO date (agy's `reset_time`, Copilot's `resetDate`) or epoch
 * milliseconds (seconds below 1e12, as Claude Code's are). Null for anything else: no reset is shown rather than one made up.
 */
export function isoTime(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const d = new Date(v < 1e12 ? v * 1000 : v)
    return Number.isNaN(d.getTime()) ? null : d.toISOString()
  }
  if (typeof v === 'string' && v.trim() && !Number.isNaN(Date.parse(v))) return new Date(v).toISOString()
  return null
}

const MODELS_NAME = msg({
  id: 'project.limit.models',
  defaultMessage: '{models, select, gemini {Gemini models} otherModels {Other models} premium {Premium requests} chat {Chat messages} completions {Code completions} other {{models}}}{window, select, weekly {, weekly} other {}}',
  description: "The name of a plan limit that covers part of a plan (HI-2734), shown where Combwork says \"{name} limit\": which models or requests it is for (Antigravity's Gemini models, or its other providers' models; Copilot's premium requests, chat messages or code completions; else the provider's own word, {models}), and, for a weekly one, that it is weekly. \"Other models\" are the models of providers other than Google."
})

const SCOPE_NAME = msg({
  id: 'project.limit.scoped',
  defaultMessage: '{name}{window, select, weekly {, weekly} fiveHour {, 5-hour} hours {, {hours, plural, one {#-hour} other {#-hour}}} other {}}',
  description: "The name of a plan limit the provider names itself (HI-1125: one of Codex's limits other than its own, such as \"gpt-5.2-codex-sonic\"), shown where Combwork says \"{name} limit\": its name as the provider gives it ({name}, never translated), and its window: weekly, 5-hour, or another number of hours ({hours})."
})

/**
 * What a plan limit is called, for the messages that say "{label} limit" (HI-2734): a limit of part of a plan (`models`)
 * by its models and window, in the language shown; one the provider names (`scope`, HI-1125) by that name as it is and
 * its window; any other by its label, as the provider says it.
 */
export function limitName(l: Pick<PlanLimit, 'label' | 'models' | 'scope' | 'windowMinutes'>): string {
  if (l.scope) return tr(SCOPE_NAME, scopeNameValues(l))
  if (!l.models) return l.label
  return tr(MODELS_NAME, limitNameValues(l))
}

/**
 * The same name as text (HI-2734): a message with its values, for a message that is said in more than one language (a
 * plan notice's title, shown in the window's language and told the Agent API in English), so each formats it in its own.
 */
export function limitNameText(l: Pick<PlanLimit, 'label' | 'models' | 'scope' | 'windowMinutes'>): TextPart {
  if (l.scope) return { m: SCOPE_NAME, values: scopeNameValues(l) }
  return l.models ? { m: MODELS_NAME, values: limitNameValues(l) } : l.label
}

/** The window the name of a limit a provider names says (HI-1125: Codex's other limits have 5-hour and other windows): weekly, 5-hour, whole hours, else none. */
export const nameWindow = (minutes: number | null): { window: 'weekly' | 'fiveHour' | 'hours' | 'other'; hours: number } => ({
  window: minutes === 7 * 24 * 60 ? 'weekly' : minutes === 300 ? 'fiveHour' : minutes && minutes % 60 === 0 ? 'hours' : 'other',
  hours: minutes ? minutes / 60 : 0
})

const scopeNameValues = (l: Pick<PlanLimit, 'scope' | 'windowMinutes'>): { name: string; window: string; hours: number } => ({ name: l.scope ?? '', ...nameWindow(l.windowMinutes) })

const limitNameValues = (l: Pick<PlanLimit, 'models' | 'windowMinutes'>): { models: string; window: string } => ({ models: l.models ?? '', window: l.windowMinutes === 7 * 24 * 60 ? 'weekly' : 'other' })

/** Whether a limit has a share used to show and warn of (HI-2734): not an unlimited one, nor one the plan doesn't include. */
export const hasShare = (l: Pick<PlanLimit, 'unlimited' | 'notIncluded'>): boolean => !l.unlimited && !l.notIncluded

/** A limit's window as the plan-limit messages select on: the 5-hour and weekly ones, else "other" (named by limitName). */
export function limitWindow(l: Pick<PlanLimit, 'windowMinutes' | 'models' | 'scope'>): 'fiveHour' | 'weekly' | 'other' {
  if (l.models || l.scope) return 'other'
  return l.windowMinutes === 300 ? 'fiveHour' : l.windowMinutes === 7 * 24 * 60 ? 'weekly' : 'other'
}

/** A kept limit as the window shows it (HI-3668): `outOfDate` when its period is over, the last reading of it kept. */
export type ShownLimit = PlanLimit & { outOfDate?: true }

/**
 * The kept limits the window shows (#383, HI-3668): those still in their period; and, for a provider whose readings may
 * never come again (capabilities.usage.planUsageSporadic: Copilot), those whose period is over too, marked out of date: the
 * last known, never shown as a share. Otherwise one whose reset has passed with no new report isn't shown as it was.
 */
export function shownLimits(limits: readonly PlanLimit[] | undefined, now: number, keepPastReset: boolean): ShownLimit[] {
  const out: ShownLimit[] = []
  for (const l of limits ?? []) {
    const over = !!l.resetsAt && Date.parse(l.resetsAt) <= now
    if (!over) out.push(l)
    else if (keepPastReset) out.push({ ...l, outOfDate: true })
  }
  return out
}
