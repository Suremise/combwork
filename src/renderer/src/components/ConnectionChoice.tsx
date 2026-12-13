import { useEffect, useMemo, useState, type ReactNode } from 'react'
import type { AgentInstallInfo, AppSettings, Connection, LiveSessionState, ProviderId, ReadinessIssue } from '@shared/types'
import { connectionSummary } from './ConnectionDefaults'
import { connectionsOn, type ConnectionsView } from '@shared/accounts'
import { enabledProviders, providerDescriptor, providerName, providersInUse, providerWarnings } from '@shared/providers'
import { fmt, msg, tr } from '@shared/i18n'
import { call, errorMessage } from '../api'
import { notify, set, setActivity, useStore } from '../store'
import { cliReadyOf, connectionCli, connectionOf, firstReadyConnection, firstUsableConnection, offeredConnections, noneSignedInHere, offHereChoice, orderedAccounts, type AssistantNeed, type ConnectionShown } from '@shared/connectionLabel'

export { cliReadyOf, connectionCli, firstReadyConnection, firstUsableConnection, offeredConnections }
import { Icon, Tooltip } from './ui'
import { ServerContextLine } from './ServerDiagnostics'
import { parseBaseUrl } from '@shared/serverConnection'

/**
 * Which connection an agent or the Assistant runs on (HI-2108; HI-2105's design): a named setup on an account (model,
 * effort, context, mode), grouped by account, only those usable in this workspace (an account on here, or the CLI's own
 * home), in the one order (decision A). The CLI follows from it. A saved choice that is off here or gone stays listed and
 * says so, so nothing changes silently.
 */

const M = {
  label: msg({ id: 'connections.choice.label', defaultMessage: 'Connection', description: "Label of the choice of connection an agent runs on (Agent Settings, Add Agent, Settings → Assistant): which login or service runs it." }),
  account: msg({ id: 'connections.choice.account', defaultMessage: '{account} ({cli})', description: 'A group in the choice of connection (HI-2108): the account the connections under it are on ({account}: its name, "Personal") and its coding agent CLI ({cli}: "Claude Code").' }),
  off: msg({ id: 'connections.choice.offHere', defaultMessage: "{name} (its account is off here: its CLI's first usable connection runs it)", description: "A choice of connection that is chosen but on an account turned off in this workspace ({name}: the connection's name) (HI-2108): the agent runs on its CLI's first usable connection instead." }),
  gone: msg({ id: 'connections.choice.removed', defaultMessage: "A removed connection (its CLI's first usable one runs it)", description: "A choice of connection that no longer exists (HI-2108): the agent runs on its CLI's first usable connection until another is chosen." }),
  pick: msg({ id: 'connections.choice.pick', defaultMessage: 'Choose a connection', description: 'The first choice of connection when none is chosen yet (HI-2108).' }),
  notInstalled: msg({ id: 'connections.choice.notInstalled', defaultMessage: "{cli} isn't installed", description: "Why a connection is greyed out in the choice of connection (HI-2108 round 1): its coding agent CLI ({cli}: \"Codex\") isn't installed on this PC. A short clause, lower case after the name." }),
  unavailable: msg({ id: 'connections.choice.unavailable', defaultMessage: '{name} — {why}', description: "A choice of connection that can't be chosen here (HI-2108), greyed out: its name ({name}) and why ({why}, a short clause)." }),
  newConnection: msg({ id: 'connections.choice.new', defaultMessage: 'New Connection…', description: "Button beside the choice of connection (Add Agent, HI-2108): opens the connection dialog to make another setup (model, effort, mode) on the chosen connection's account." }),
  none: msg({ id: 'connections.choice.noneHere', defaultMessage: 'No account is on in this workspace. Add one in Settings → Accounts & Connections.', description: 'Under the choice of connection when no account is on in this workspace (HI-2108). Settings → Accounts & Connections names a section.' }),
  noneCli: msg({ id: 'connections.choice.noneCli', defaultMessage: 'No {cli} account is on in this workspace. Add one in Settings → Accounts & Connections.', description: 'Under the choice of connection when no account of the coding agent CLI it is limited to ({cli}: "Claude Code") is on in this workspace (HI-2108). Settings → Accounts & Connections names a section.' }),
  offHere: msg({ id: 'connections.choice.offHereAll', defaultMessage: 'No account is on in this workspace: {n, plural, one {{names} is off here.} other {{names} are off here.}} Turn one on with On here in Settings → Accounts & Connections.', description: 'Under the choice of connection (HI-2650) when no account is on in this workspace but some exist, all off here. {names}: their names, joined ("Work and Personal"); {n}: how many. On here is the switch on each account\'s row in Settings → Accounts & Connections.' })
}

/** Why no account is usable here, as a line (HI-2650): those off here named, else none to add (`cli`: that CLI's only). */
function noAccountLine(view: ConnectionsView, ready: ReturnType<typeof cliReadyOf>, cli?: ProviderId): string {
  const off = offHereChoice(view, ready, cli)
  if (off.kind === 'one') return tr(M.offHere, { n: 1, names: off.name })
  if (off.kind === 'several') return tr(M.offHere, { n: off.names.length, names: fmt.list(off.names) })
  return cli ? tr(M.noneCli, { cli: providerName(cli) }) : tr(M.none)
}

/**
 * The list as last read, by when it was asked (the workspace, its change count and the CLIs turned on: a change reads it
 * again, so the rows, choices and the load dialog follow at once): one read for every row asking.
 */
let listed: { key: string; view: Promise<ConnectionsView | null>; got?: ConnectionsView | null } | null = null
function listFor(key: string): NonNullable<typeof listed> {
  if (listed?.key !== key) {
    const entry: NonNullable<typeof listed> = { key, view: call('connections:list').catch(() => null) }
    void entry.view.then((v) => (entry.got = v))
    listed = entry
  }
  return listed
}

/** Combwork's connections and this window's workspace's choice of them, read again as they change. */
export function useConnections(): ConnectionsView | null {
  const changed = useStore((s) => s.connectionsChanged)
  const wsPath = useStore((s) => s.workspace?.path ?? null)
  // The CLIs turned on (the view lists those with connections that are): a string, so the selector stays stable.
  const enabled = useStore((s) => enabledProviders(s.settings).map((p) => p.id).join())
  const key = `${wsPath ?? ''}\n${changed}\n${enabled}`
  const [view, setView] = useState<ConnectionsView | null>(() => listFor(key).got ?? null)
  useEffect(() => {
    let live = true
    const entry = listFor(key)
    if (entry.got !== undefined) setView(entry.got)
    else void entry.view.then((v) => live && setView(v))
    return () => {
      live = false
    }
  }, [key])
  return view
}

/**
 * Which providers' problems this window shows (#474): none of those turned on installed, or else those turned on that
 * this workspace's agents (the Assistant's too) use, or that a new agent would (decision A: the first usable
 * connection's CLI). Recomputed when settings, what's installed, the workspace or its connections change.
 */
export function useProviderWarnings(): ReturnType<typeof providerWarnings> {
  const settings = useStore((s) => s.settings)
  const providers = useStore((s) => s.providers)
  const workspace = useStore((s) => s.workspace)
  const view = useConnections()
  return useMemo(() => {
    const hosts = [...(workspace?.projects ?? []), ...(workspace?.assistant ? [workspace.assistant] : [])]
    const first = connectionCli(view, firstReadyConnection(view, settings, cliReadyOf(providers)).id)
    return providerWarnings(settings, (id) => providers[id], providersInUse(settings, hosts, first))
  }, [settings, providers, workspace, view])
}

/** A connection's values in a line (Settings' connection rows' own: connectionSummary), with its account found in the view. */
export function connectionLine(view: ConnectionsView | null, c: Connection, settings: AppSettings | null): string | null {
  const account = view ? orderedAccounts(view).find((a) => a.id === c.account) : undefined
  return account ? connectionSummary(c, account, settings) : null
}

/**
 * The choice of connection (HI-2108): `value` its id ('' while none is chosen); grouped by account, only accounts usable
 * here; `cli` limits it to one CLI's. `unavailable` greys one out, saying why (the Assistant: one in the CLI's own mode).
 * `onNew` shows New Connection…, given the account of the one chosen (else the first offered). `summary` (default on): its
 * values under it. `label` false: no label (the caller has one). `empty`: a first choice of '' with that text, always
 * there (HI-2118: the template dialogs' "Keep each one's", "Same as its role"); `ariaLabel` names it in place of "Connection".
 */
export function ConnectionChoice({ id, value, onChange, cli, unavailable, onNew, summary = true, label = true, empty, ariaLabel }: { id?: string; value: string; onChange: (id: string) => void; cli?: ProviderId; unavailable?: (c: Connection) => string | null; onNew?: (account: string) => void; summary?: boolean; label?: boolean; empty?: string; ariaLabel?: string }) {
  const view = useConnections()
  const settings = useStore((s) => s.settings)
  const providers = useStore((s) => s.providers)
  if (!view) return null
  const offered = offeredConnections(view, settings, cli)
  const ready = cliReadyOf(providers)
  // Greyed out: its CLI isn't installed (decision A), or what the caller says (the one chosen stays choosable, to keep it).
  const why = (c: Connection): string | null => {
    const cliOfIt = connectionCli(view, c.id)
    if (cliOfIt && ready(cliOfIt) === 'no') return tr(M.notInstalled, { cli: providerName(cliOfIt) })
    return unavailable?.(c) ?? null
  }
  const accounts = orderedAccounts(view).filter((a) => offered.some((c) => c.account === a.id))
  const chosen = value ? view.connectionRows?.find((c) => c.id === value) : undefined
  const chosenOffered = offered.some((c) => c.id === value)
  const newOn = chosen && chosenOffered ? chosen.account : offered[0]?.account
  return (
    <>
      {label && <label htmlFor={id}>{tr(M.label)}</label>}
      <div className="connection-choice">
        <div className="flex">
          <select id={id} className="input grow" aria-label={ariaLabel ?? tr(M.label)} value={value} data-connection-choice={value} onChange={(e) => onChange(e.target.value)}>
            {empty !== undefined ? <option value="">{empty}</option> : !value && <option value="">{tr(M.pick)}</option>}
            {value && !chosenOffered && <option value={value}>{chosen ? tr(M.off, { name: chosen.name }) : tr(M.gone)}</option>}
            {accounts.map((a) => (
              <optgroup key={a.id} label={tr(M.account, { account: a.name, cli: providerName(a.provider) })}>
                {connectionsOn(a.id, offered).map((c) => {
                  const off = why(c)
                  return (
                    <option key={c.id} value={c.id} disabled={!!off && c.id !== value} data-unavailable={off ? '' : undefined}>
                      {off ? tr(M.unavailable, { name: c.name, why: off }) : c.name}
                    </option>
                  )
                })}
              </optgroup>
            ))}
          </select>
          {onNew && newOn && (
            <button type="button" className="btn small subtle" data-new-connection onClick={() => onNew(newOn)}>
              <Icon name="add" /> {tr(M.newConnection)}
            </button>
          )}
        </div>
        {summary && chosen && (
          <div className="hint" data-connection-summary>
            {connectionLine(view, chosen, settings)}
          </div>
        )}
        {/* None usable (not for a test copy on its CLI test home, whose account is made as its first agent needs it). */}
        {!offered.length && !view.testHome.length && (
          <div className="hint" data-no-account>
            {noAccountLine(view, ready, cli)}{' '}
            <a onClick={openConnections}>{tr(SETUP.open)}</a>
          </div>
        )}
      </div>
    </>
  )
}

const MARK = {
  own: msg({ id: 'connections.mark.own', defaultMessage: '{name}: its own choice', description: "The hover of an agent's connection in its row (HI-1769): the connection ({name}) was chosen for it in its Agent Settings." }),
  offFallback: msg({ id: 'connections.mark.offHere', defaultMessage: "{wanted} is on an account that's off in this workspace: {name}, matched on the first account on here, runs it", description: "The hover of an agent's connection in its row (HI-2108, HI-3213): its own connection ({wanted}) is on an account turned off in this workspace, so {name} runs it: the connection on the first account on here with the same tag, else the same name, else that account's first." }),
  missing: msg({ id: 'connections.mark.removed', defaultMessage: "The connection chosen for it was removed: {name}, its CLI's first usable connection, runs it until you choose another in its Agent Settings", description: "The hover of an agent's connection in its row (HI-2108): its connection was removed, so its CLI's first usable connection ({name}) runs it. Agent Settings names a dialog." }),
  offNoDefault: msg({ id: 'connections.mark.offNoDefault', defaultMessage: '{wanted} is off here', description: "An agent's row, in place of its connection (HI-1769): its own connection ({wanted}) is off in this workspace and no other is on to run it. Short." }),
  offNoDefaultTip: msg({ id: 'connections.mark.offNoDefaultUsable', defaultMessage: "{wanted} is off in this workspace, and no other {cli} account is on: it can't start until one is (Settings → Accounts & Connections).", description: "The hover of an agent's row (HI-2108): its own connection ({wanted}) is on an account off here and no other account of its CLI ({cli}) is on in this workspace. Settings → Accounts & Connections names a section." }),
  none: msg({ id: 'connections.mark.none', defaultMessage: 'No connection', description: "An agent's row, in place of its connection (HI-1769): the workspace has no connection on for its CLI, so it can't start. Short." }),
  noneTip: msg({ id: 'connections.mark.noneUsable', defaultMessage: "No {cli} account is on in this workspace: it can't start until one is (Settings → Accounts & Connections).", description: "The hover of an agent's row (HI-2108): no account of its CLI ({cli}: \"Claude Code\") is on in this workspace. Settings → Accounts & Connections names a section." }),
  other: msg({ id: 'connections.mark.other', defaultMessage: 'Runs on {running} until it restarts. Chosen now: {chosen}', description: "The hover of a running agent's connection in its row (HI-1769, shown with a ⟳ mark): its run is on one connection ({running}) and the one it would start on now is another ({chosen}: a connection's name, or why none can run it). It keeps the one it runs on until it restarts." }),
  anotherMark: msg({ id: 'connections.mark.anotherMark', defaultMessage: 'Running on another connection than the one chosen', description: "Accessible label of the ⟳ mark beside a running agent's connection in its row (HI-1769)." })
}

/** Why none can run an agent, short (a row) or in full (its hover). */
function unusable(s: ConnectionShown, cli: string, full: boolean): string {
  const d = s.desired
  if (d.ok) return ''
  const wanted = d.wantedName ?? ''
  if (d.why === 'offNoDefault') return tr(full ? MARK.offNoDefaultTip : MARK.offNoDefault, { wanted, cli })
  return full ? tr(MARK.noneTip, { cli }) : tr(MARK.none)
}

/** The desired connection in a hover: its name and how it was chosen, or why none can run it. */
function desiredText(s: ConnectionShown, wantedName: string | undefined, cli: string): string {
  const d = s.desired
  if (!d.ok) return unusable(s, cli, true)
  if (d.note === 'offFallback') return tr(MARK.offFallback, { wanted: wantedName ?? '', name: d.name })
  if (d.note === 'missing') return tr(MARK.missing, { name: d.name })
  return tr(MARK.own, { name: d.name })
}

/** An agent's connection as a row's text (HI-1769: the agents' tables): its name (⟳ running on another), or why none. */
export function connectionCellText(own: string | undefined, provider: ProviderId, launched: LiveSessionState['launchedConnection'] | undefined, view: ConnectionsView | null): string | null {
  const s = connectionOf(own, provider, launched, view)
  if (!s) return null
  return s.shown ? `${s.shown.name}${s.other ? ' ⟳' : ''}` : unusable(s, providerDescriptor(provider).name, false)
}

/** Why nothing can start here (HI-2108): no account is on in this workspace, as the choice says it (HI-2650: those off here named). */
export const noAccountText = (view: ConnectionsView | null, providers: Parameters<typeof cliReadyOf>[0]): string => (view ? noAccountLine(view, cliReadyOf(providers)) : tr(M.none))

/**
 * Whether no account is on in this workspace for a choice to offer (HI-2108): none offered, and this isn't a test copy
 * on its CLI test home (whose account is made as its first agent needs it).
 */
export const noAccountHere = (view: ConnectionsView | null, settings: Parameters<typeof offeredConnections>[1]): boolean => !!view && !offeredConnections(view, settings).length && !view.testHome.length

/**
 * A CLI's readiness as this window shows it (HI-3490): its own (main's, the same in every window), and, once it is found,
 * the items about its accounts on in this window's workspace (the connections view's: Codex's sandbox, per account).
 */
export function readinessHere(cli: ProviderId, info: Pick<AgentInstallInfo, 'found' | 'readiness'> | undefined, view: Pick<ConnectionsView, 'readiness'> | null | undefined): ReadinessIssue[] {
  const own = info?.readiness ?? []
  const accounts = info?.found ? (view?.readiness?.[cli] ?? []) : []
  return accounts.length ? [...own, ...accounts] : own
}

/** Opens Settings → Accounts & Connections. */
export function openConnections(): void {
  set({ settingsSection: 'accounts', settingsQuery: '' })
  setActivity('settings')
}

/**
 * Whether a CLI needs a connection before anything of it starts here (HI-1755's 1a, for everyone since S8): it has
 * connections and is on (the view lists it), none is on in this workspace, and this isn't a test copy on its CLI test
 * home. Copilot (none: its own login) never does.
 */
export const needsConnection = (view: ConnectionsView | null, cli: ProviderId): boolean => !!view && view.providers.includes(cli) && !view.testHome.includes(cli) && !view.workspace[cli]?.default

const SETUP = {
  text: msg({ id: 'project.banner.connectionSetup', defaultMessage: "No {cli} account is on in this workspace, so its agents can't start. Add one and sign it in.", description: 'Banner in a project whose agents\' CLI ({cli}: "Claude Code") has no account (a sign-in or server) on in the workspace (HI-1755; HI-2108).' }),
  add: msg({ id: 'project.banner.connectionSetupAdd', defaultMessage: 'Add an Account', description: 'Button on the banner asking for an account (HI-2108): opens Settings → Accounts & Connections.' }),
  setupLine: msg({ id: 'shell.setup.connections', defaultMessage: '{n, plural, =0 {{cli} signs in per account, and none is on in this workspace yet: add one and sign it in.} one {{cli} signs in per account: # is on in this workspace.} other {{cli} signs in per account: # are on in this workspace.}}', description: 'Provider Setup, for a coding agent CLI ({cli}: "Claude Code") that signs in per account (Settings → Accounts & Connections) rather than here (HI-1774; HI-2108). {n} is how many of its accounts are on in the open workspace.' }),
  setupLineOff: msg({ id: 'shell.setup.connectionsOff', defaultMessage: '{cli} signs in per account, and none is on in this workspace: {n, plural, one {{names} is off here.} other {{names} are off here.}} Turn one on with On here.', description: 'Provider Setup (HI-2650), for a coding agent CLI ({cli}: "Claude Code") that signs in per account, when it has accounts but none is on in the open workspace. {names}: their names, joined ("Work and Personal"); {n}: how many. On here is the switch on each account\'s row in Settings → Accounts & Connections, which the button beside it opens.' }),
  setupLineSignedOut: msg({ id: 'shell.setup.connectionsSignedOut', defaultMessage: '{cli} signs in per account, and {n, plural, one {the one on in this workspace is not signed in: sign it in.} other {none of the # on in this workspace is signed in: sign one in.}}', description: 'Provider Setup (HI-3278), for a coding agent CLI ({cli}: "Codex") that signs in per account (Settings → Accounts & Connections), when every account of it on in the open workspace is signed out, so its agents can\'t start. {n}: how many are on. The button beside it opens Settings → Accounts & Connections.' }),
  open: msg({ id: 'shell.setup.openConnections', defaultMessage: 'Open Accounts & Connections', description: "Provider Setup's button (HI-2108): opens Settings → Accounts & Connections, where a coding agent CLI's accounts are added and signed in." })
}

const OFF = {
  one: msg({ id: 'project.banner.offHereOne', defaultMessage: "{where, select, assistant {{name}, your {cli} account, is off in this workspace, so the Assistant can't start.} empty {{name}, your {cli} account, is off in this workspace, so a new agent can't start.} other {{name}, your {cli} account, is off in this workspace, so its agents can't start.}}", description: "Banner (HI-2650) where nothing can start for want of a connection, and exactly one account ({name}, the user's name for it; {cli}: \"Claude Code\") exists but is off in this workspace. {where}: assistant, the Assistant panel; empty, a project with no agents yet; other, a project's agents. Its button turns the account on here." }),
  several: msg({ id: 'project.banner.offHereSeveral', defaultMessage: "{where, select, assistant {{names} are off in this workspace, so the Assistant can't start. Turn one on in Settings.} empty {{names} are off in this workspace, so a new agent can't start. Turn one on in Settings.} other {{names} are off in this workspace, so its agents can't start. Turn one on in Settings.}}", description: "Banner (HI-2650) where nothing can start for want of a connection, and several accounts exist but are all off in this workspace. {names}: their names, joined (\"Work and Personal\"). {where}: assistant, the Assistant panel; empty, a project with no agents yet; other, a project's agents. Its button opens Settings → Accounts & Connections." }),
  turnOn: msg({ id: 'project.banner.turnOnHere', defaultMessage: 'Turn On Here', description: "Button on the banner (HI-2650): turns the one account it names on in this workspace (as its On here switch in Settings → Accounts & Connections does)." }),
  choose: msg({ id: 'project.banner.chooseInSettings', defaultMessage: 'Choose in Settings', description: "Button on the banner (HI-2650) when several accounts are off in this workspace: opens Settings → Accounts & Connections to turn one on." }),
  empty: msg({ id: 'project.banner.noAccountEmpty', defaultMessage: "No account is on in this workspace, so a new agent can't start. Add one and sign it in.", description: "Banner in a project with no agents yet (HI-2650) when no account (a sign-in or server a coding agent CLI uses) exists to run one. Its button opens Settings → Accounts & Connections." }),
  failed: msg({ id: 'project.banner.turnOnFailed', defaultMessage: "Couldn't turn {name} on here", description: "An error's title (HI-2650): the banner's Turn On Here, turning the account {name} on in this workspace, failed." })
}

/**
 * Asks for a connection (HI-1755, 1a): where a CLI with connections has none on in the workspace, nothing of it
 * starts (never on the CLI's own login). What it offers (HI-2650, offHereChoice; nothing turned on until clicked): one
 * account off here, Turn On Here (this window's workspace only); several, Choose in Settings; none, Add an Account.
 * `where`: a project's agents (`cli`: theirs), the Assistant (HI-1774), or a project with no agents yet (`empty`, any CLI).
 */
export function NoConnectionBanner({ cli, where = 'project' }: { cli?: ProviderId; where?: 'project' | 'assistant' | 'empty' }) {
  const view = useConnections()
  const providers = useStore((s) => s.providers)
  const [busy, setBusy] = useState(false)
  const choice = view ? offHereChoice(view, cliReadyOf(providers), cli) : { kind: 'none' as const, ...(cli ? { cli } : {}) }
  const text =
    choice.kind === 'one'
      ? tr(OFF.one, { where, name: choice.name, cli: providerDescriptor(choice.cli).name })
      : choice.kind === 'several'
        ? tr(OFF.several, { where, names: fmt.list(choice.names) })
        : where === 'assistant'
          ? tr(ASSISTANT.noneAny)
          : cli
            ? tr(SETUP.text, { cli: providerDescriptor(cli).name })
            : tr(OFF.empty)
  const turnOn = async (id: string, name: string): Promise<void> => {
    setBusy(true)
    try {
      await call('connections:setOn', id, true)
    } catch (e) {
      notify('error', tr(OFF.failed, { name }), errorMessage(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    // The wrap-banner layout (HI-2535): in a narrow pane the button goes under the message, not beside a thin column of it.
    <div className="banner warn wrap-banner" data-connection-setup={where} data-off-here={choice.kind}>
      <span className="wrap-banner-text">
        <Icon name="plug" />
        <span className="grow">{text}</span>
      </span>
      <span className="wrap-banner-actions">
        {choice.kind === 'one' ? (
          <button className="btn small primary" data-turn-on-here={choice.id} disabled={busy} aria-busy={busy || undefined} onClick={() => void turnOn(choice.id, choice.name)}>
            {tr(OFF.turnOn)}
          </button>
        ) : (
          <button className="btn small primary" data-open-connections onClick={openConnections}>
            {tr(choice.kind === 'several' ? OFF.choose : SETUP.add)}
          </button>
        )}
      </span>
    </div>
  )
}

const ASSISTANT = {
  noneAny: msg({ id: 'assistant.banner.noAccountAny', defaultMessage: "No account is on in this workspace, so the Assistant can't start. Add one for any coding agent Combwork supports and sign it in: the Assistant runs on the first one in your order of accounts.", description: 'Banner in the Assistant panel (HI-2899) when the Assistant names no coding agent CLI of its own (a new workspace) and no account (a sign-in or server, of any CLI: Claude Code, Codex, Copilot…) is on in the workspace. Its button opens Settings → Accounts & Connections.' }),
  noneFor: msg({ id: 'assistant.banner.noAccountFor', defaultMessage: "{others, select, yes {The Assistant runs on {cli}, and no {cli} account is on in this workspace, so it can't start. Add one, or choose another coding agent's account in the Assistant's settings.} other {The Assistant runs on {cli}, and no {cli} account is on in this workspace, so it can't start. Add one and sign it in.}}", description: 'Banner in the Assistant panel (HI-2899) when the Assistant runs on a coding agent CLI chosen in its settings ({cli}: "Codex") and none of that CLI\'s accounts is on in the workspace. {others}: yes when another CLI\'s account is on, to choose in the Assistant\'s settings (a second button opens them); keep the select keys.' }),
  signedOut: msg({ id: 'assistant.banner.signedOut', defaultMessage: "{name}, the Assistant's {cli} account, is signed out, so the Assistant can't start. Sign it in again in Settings → Accounts & Connections.", description: 'Banner in the Assistant panel (HI-2899) when the account the Assistant runs on ({name}: the user\'s name for its connection; {cli}: "Claude Code") is signed out. Settings → Accounts & Connections is where accounts are signed in: its button opens it.' })
}

/**
 * The Assistant panel's banner while it can't start for want of an account (HI-2899, assistantNeed): accounts off here
 * (NoConnectionBanner's choice, any CLI's for an Assistant that names none), its account signed out, or none added, in
 * words that name only the CLI it really runs on (never Claude Code by default), with what to do. `settingsLabel`: the
 * Assistant's own Assistant Settings… (its panel's menu item), for the button that opens them.
 */
export function AssistantAccountBanner({ need, settingsLabel }: { need: Exclude<AssistantNeed, { kind: 'ok' }>; settingsLabel: string }) {
  if (need.kind === 'off') return <NoConnectionBanner {...(need.choice.cli ? { cli: need.choice.cli } : {})} where="assistant" />
  const text = need.kind === 'signedOut' ? tr(ASSISTANT.signedOut, { name: need.name, cli: providerDescriptor(need.cli).name }) : need.kind === 'noneFor' ? tr(ASSISTANT.noneFor, { cli: providerDescriptor(need.cli).name, others: need.others ? 'yes' : 'no' }) : tr(ASSISTANT.noneAny) // i18n-ignore: select keys
  return (
    <div className="banner warn wrap-banner" data-connection-setup="assistant" data-assistant-need={need.kind}>
      <span className="wrap-banner-text">
        <Icon name="plug" />
        <span className="grow">{text}</span>
      </span>
      <span className="wrap-banner-actions">
        <button className="btn small primary" data-open-connections onClick={openConnections}>
          {tr(need.kind === 'signedOut' ? SETUP.open : SETUP.add)}
        </button>
        {need.kind === 'noneFor' && need.others && (
          <button className="btn small" data-open-assistant-settings onClick={() => set({ assistantSettingsOpen: true })}>
            {settingsLabel}
          </button>
        )}
      </span>
    </div>
  )
}

const INTRO = {
  text: msg({ id: 'connections.intro.text', defaultMessage: "Agents now run on accounts: add one for {clis} in Settings → Accounts & Connections and sign it in there. Combwork no longer uses the sign-in of your own terminal, which stays as it is.", description: 'A one-time banner in the main window (HI-1774; HI-2108): coding agents now each run on an account (a sign-in Combwork keeps, Settings → Accounts & Connections) and none has been added yet. {clis} names the coding agent CLIs, joined ("Claude Code and Codex").' }),
  add: msg({ id: 'connections.intro.add', defaultMessage: 'Add an Account', description: 'The one-time accounts banner\'s button (HI-2108): opens Settings → Accounts & Connections.' }),
  dismiss: msg({ id: 'connections.intro.dismiss', defaultMessage: 'Dismiss', description: 'The one-time connections banner\'s button: hides it for good.' })
}

/**
 * The one-time notice that agents run on connections (HI-1774): while none was ever added (an upgrade from 0.9, or a new
 * install) and it wasn't dismissed. Main decides (ConnectionsView.intro), so every window shows and hides it together.
 */
export function ConnectionsIntroBanner() {
  const view = useConnections()
  if (!view?.intro?.length) return null
  return (
    <div className="banner info wrap-banner" data-connections-intro>
      <span className="wrap-banner-text">
        <Icon name="plug" />
        <span className="grow">{tr(INTRO.text, { clis: fmt.list(view.intro.map((p) => providerDescriptor(p).name)) })}</span>
      </span>
      <span className="wrap-banner-actions">
        <button className="btn small primary" onClick={openConnections}>
          {tr(INTRO.add)}
        </button>
        <button className="btn small" data-dismiss-intro onClick={() => void call('connections:dismissIntro')}>
          {tr(INTRO.dismiss)}
        </button>
      </span>
    </div>
  )
}

/**
 * Provider Setup's line for a CLI that signs in per account (HI-1774), in place of a sign-in of its own: how many are on
 * in this workspace, and Open Accounts & Connections. Nothing for a CLI without connections, or a test copy on its CLI test home.
 */
export function ConnectionSetupLine({ cli, onOpen }: { cli: ProviderId; onOpen: () => void }) {
  const view = useConnections()
  const providers = useStore((s) => s.providers)
  if (!view?.providers.includes(cli) || view.testHome.includes(cli)) return null
  const n = view.workspace[cli]?.on.length ?? 0
  // None on, but some added (HI-2650): they are off here, never "add one".
  const off = n ? null : offHereChoice(view, cliReadyOf(providers), cli)
  const offNames = off?.kind === 'one' ? [off.name] : off?.kind === 'several' ? off.names : []
  // Some on, but each signed out (HI-3278): its agents can't start, so it warns, as none on does.
  const signedOut = !!n && noneSignedInHere(view, cli)
  return (
    <div className={['banner', n && !signedOut ? 'info' : 'warn'].join(' ')} data-connection-setup-line={n} data-signed-out={signedOut || undefined} style={{ borderRadius: 6, marginBottom: 10 }}>
      <Icon name="plug" />
      <span className="grow">{offNames.length ? tr(SETUP.setupLineOff, { cli: providerDescriptor(cli).name, n: offNames.length, names: fmt.list(offNames) }) : signedOut ? tr(SETUP.setupLineSignedOut, { cli: providerDescriptor(cli).name, n }) : tr(SETUP.setupLine, { cli: providerDescriptor(cli).name, n })}</span>
      <button className="btn small primary" data-open-connections onClick={() => {
          onOpen()
          openConnections()
        }}>
        {tr(SETUP.open)}
      </button>
    </div>
  )
}

/**
 * Provider Setup's server lines (HI-2683): each server connection of this CLI on this PC (a local model server), with
 * its model's context as last read and Check Server….
 */
export function ServerSetupLines({ cli }: { cli: ProviderId }) {
  const view = useConnections()
  const local = (view?.connections ?? []).filter((a) => a.provider === cli && a.kind === 'server' && !!a.server && (() => {
    const b = parseBaseUrl(a.server!.baseUrl)
    return b.ok && b.thisPc
  })())
  if (!local.length) return null
  return (
    <div className="server-setup-lines" data-server-setup-lines={cli}>
      {local.map((a) => (
        <div key={a.id} className="flex">
          <span className="muted">{a.name}</span>
          <ServerContextLine c={a} />
        </div>
      ))}
    </div>
  )
}

/**
 * An agent's connection in its rows (HI-1769: the Agents list, the Overview, the agents' hover lists): the one it runs on
 * while it runs (⟳ when that isn't the one chosen now), else the one a start would use, or why none can. Nothing where
 * connections aren't shown (a CLI without them).
 */
export function ConnectionMark({ own, provider, launched, className, fallback = null }: { own: string | undefined; provider: ProviderId; launched?: LiveSessionState['launchedConnection']; className?: string; fallback?: ReactNode }) {
  const view = useConnections()
  const s = connectionOf(own, provider, launched, view)
  if (!s) return <>{fallback}</>
  const cli = providerDescriptor(provider).name
  const ownName = own ? view?.connectionRows?.find((c) => c.id === own)?.name : undefined
  const tip = s.other ? tr(MARK.other, { running: s.shown!.name, chosen: s.desired.ok ? s.desired.name : unusable(s, cli, false) }) : desiredText(s, ownName, cli)
  const state = s.desired.ok ? (s.desired.note ?? 'own') : s.desired.why
  return (
    <Tooltip content={tip}>
      <span className={['agent-connection', className].filter(Boolean).join(' ')} data-connection={s.shown?.id ?? ''} data-connection-state={state} data-connection-other={s.other ? '' : undefined}>
        {s.shown ? (
          s.shown.name
        ) : (
          <>
            <Icon name="warning" /> {unusable(s, cli, false)}
          </>
        )}
        {s.other && <span aria-label={tr(MARK.anotherMark)}> ⟳</span>}
      </span>
    </Tooltip>
  )
}
