/**
 * Combwork's installer checks in Windows Sandbox (the Sandbox checks, a release step: RELEASING.md, tests/e2e/README.md):
 * fresh install and first run, first run with no CLIs, a CLI appearing while Combwork runs, the upgrade from the previous
 * release, uninstall, a new workspace, a clean install searched for the old name (HI-2592), and the profile move the installer
 * couldn't make, made by the app at start (HI-2602). Drives the windows-sandbox MCP server (the combwork-mcp project's) over stdio, as
 * any MCP client does: one Sandbox for scenarios 1, 2, 3, 5 and 6, a second for 4, a third for 9, a fourth for 11. Network off throughout, fake CLIs
 * only, nothing signed in; every command has a timeout. Writes a short report (report.md, report.json) with screenshots
 * to --report. Moved from the MCP servers repo (its windows-sandbox scenarios' checks at c5dee8a, HI-2298).
 *
 *   npm run sandbox-checks -- --installer <Combwork-Setup-x.y.z.exe> [--previous <older installer>] [--repo <Combwork repo>]
 *        [--server <windows-sandbox server.js>] [--report <folder>] [--only fresh|upgrade|manual|edges|clean|upgrade-rc|profile-move] [--short <installer>] [--wait-min N]
 *        [--smart-app-control off] [--git <Git for Windows' folder>] [--previous-rc <a release candidate's installer>]
 *        [--shot-fault minimise]
 *
 * --shot-fault minimise (HI-3459, a test of the driver, never a release check): drive.cjs minimises each window before
 * its screenshot, the state that stalls Chromium's capture, so a run shows the driver restores it; the report says so.
 *
 * --previous-rc (HI-2587): a release candidate, for scenario 10: the upgrade from it, run beside scenario 4's whenever it is
 * given. Its version decides what scenario 10 seeds and checks, as --previous's does scenario 4's (HI-2834, previousEra):
 * a 1.1.0 prerelease (RC2) is partly converted to Combwork's names, so the names upgrade is checked from it; one from 1.1.0
 * on (1.3.0-rc.1) has Combwork's names, so the upgrade is checked keeping them and carrying its workspace over, with Git.
 *
 * --previous's version decides what scenario 4 seeds and checks (HI-2727, previousEra): from 1.0, its names moved; from
 * 1.1 on, a real workspace (a git project, cards, a lane and its slot, a connection, advanced overrides) carried over as
 * it was, with Git mapped for it. The profile move (scenario 11) is 1.0's: from a later release it isn't run (the
 * report notes it), and --only profile-move or edges then refuses.
 *
 * --repo (or CW_REPO; default this checkout) is where --previous is looked for: the newest Combwork-Setup-*.exe (or 1.0's installer) in
 * <repo>\dist other than --installer, so pass the main checkout from a worktree. The installers a run uses (--short's too, for edges, HI-3634) must sit
 * under one folder (not a drive root), their common folder, which is mapped read-only at C:\build. This checkout's tests folder (the scripts in
 * tests\sandbox\inside and the e2e fake CLIs) and its playwright-core are mapped read-only too; Node is this one's folder.
 * --server (or WSB_SERVER) is the server's server.js; by default the copy Combwork installed from the MCP catalogue in the
 * workspace holding <repo>'s main checkout (<workspace>\.combwork\mcp\windows-sandbox; from a worktree, the workspace
 * its main checkout is in, HI-2644), else a combwork-mcp checkout beside that checkout (<main>\..\mcp\servers\windows-sandbox). The server keeps its run folders in %LOCALAPPDATA%\combwork-test\sandbox.
 * --git: the clean install's git project (scenario 9) needs Git, which a fresh Windows hasn't got: this machine's Git for
 * Windows is mapped read-only at C:\tools\git (by default the folder of the git.exe on the PATH).
 * Exit code: 0 all checks passed, 1 a check failed (or a Sandbox's cleanup wasn't confirmed), 2 not run (also when the
 * Sandbox's App Control policy, e.g. Smart App Control, refuses an installer: see NotRun).
 * --smart-app-control off: the server turns Smart App Control off inside each Sandbox (never on the host), so unsigned
 * installers can be checked; the runner reads the state back before each install, and NOT RUN if it isn't off.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { execFileSync } = require('child_process')
const { timing } = require('../timing.cjs')
const { server } = require('./client.cjs')
const { stopConfirmed, list, hostProblem, SAC_QUERY, sacState } = require('./wsb.cjs')
const { evaluate, markdown, verdict, KINDS } = require('./report.cjs')
const { childEnv, baseEnv } = require('../e2e/runContext.cjs')

/**
 * The names the build gives the app (HI-2458, HI-2460): productName (its Installed-apps name), the shortcuts' name and the
 * exe's, from this checkout's package.json and electron-builder.yml, which the build checked is made from.
 */
function appNames() {
  const yml = fs.readFileSync(path.join(REPO, 'electron-builder.yml'), 'utf8')
  const field = (k) => (new RegExp(`^\\s*${k}:\\s*(.+?)\\s*$`, 'm').exec(yml) || [])[1]
  const productName = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).productName
  return { productName, shortcutName: field('shortcutName') || productName, exeName: field('executableName') || productName }
}

/** This checkout: its tests folder and playwright-core are mapped into the Sandbox. */
const REPO = path.resolve(__dirname, '..', '..')
/** Where the server keeps its run folders (config, out): the tests' own area, whatever the server's default. */
const SANDBOX_ROOT = path.join(process.env.LOCALAPPDATA || os.homedir(), 'combwork-test', 'sandbox')
/** Where the scripts that run inside the Sandbox (tests\sandbox\inside) are there: this checkout's tests folder is mapped at C:\tools\combwork-tests. */
const INSIDE = 'C:\\tools\\combwork-tests\\sandbox\\inside'
/**
 * The main checkout of the repo at `dir` (HI-2644): a worktree's (a slot in <workspace>.worktrees) is the folder holding its
 * common .git, which sits in the workspace; `dir` itself when it is the main checkout, or git can't say (no git, not a repo, bare).
 */
function mainCheckout(dir) {
  let common
  try {
    common = execFileSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', windowsHide: true, timeout: timing('spawn.hang'), stdio: ['ignore', 'pipe', 'ignore'], env: baseEnv() }).trim()
  } catch { return dir }
  return common && path.basename(common).toLowerCase() === '.git' ? path.dirname(path.resolve(common)) : dir
}
/**
 * Where the windows-sandbox server.js is looked for without --server or WSB_SERVER: the installed copy in the workspace
 * holding the repo's main checkout, then a combwork-mcp checkout beside it (from a worktree, its main checkout's workspace).
 */
function serverCandidates(repo) {
  const checkout = mainCheckout(repo)
  return [path.join(checkout, '..', '.combwork', 'mcp', 'windows-sandbox', 'server.js'), path.join(checkout, '..', 'mcp', 'servers', 'windows-sandbox', 'server.js')]
}

// The installer's name: Combwork-Setup since HI-2458, 1.0's before (a previous release's, kept in dist); and where 1.0's
// installer puts its exe.
// old-name: begin checks-inputs
const versionOf = f => (/(?:Combwork|Hive)-Setup-(\d+\.\d+\.\d+(?:-[\w.]+)?)\.exe$/i.exec(f) || [])[1]
const OLD_EXE = '%LOCALAPPDATA%\\Programs\\Hive\\Hive.exe'
const OLD_SETUP = 'Hive-Setup'
// old-name: end checks-inputs
/**
 * Semver order: major.minor.patch, then a release above its prereleases (0.9.0 > 0.9.0-rc.1 > 0.9.0-beta.1), whose
 * dot-separated parts compare numerically when both are numbers, else as text (numbers first), the shorter first on a tie.
 */
function cmpVersion(a, b) {
  const [coreA, preA] = splitVersion(a)
  const [coreB, preB] = splitVersion(b)
  for (let i = 0; i < 3; i++) if (coreA[i] !== coreB[i]) return coreA[i] - coreB[i]
  if (!preA || !preB) return !preA - !preB
  for (let i = 0; i < Math.min(preA.length, preB.length); i++) {
    const [x, y] = [preA[i], preB[i]]
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)]
    if (nx && ny) { if (Number(x) !== Number(y)) return Number(x) - Number(y) } else if (nx !== ny) return nx ? -1 : 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return preA.length - preB.length
}
function splitVersion(v) {
  const i = v.indexOf('-')
  return [(i < 0 ? v : v.slice(0, i)).split('.').map(Number), i < 0 ? null : v.slice(i + 1).split('.')]
}
/**
 * What the release an upgrade starts from left behind (HI-2727), by its version: '1.0' below 1.1.0's prereleases (the
 * app, its profile and its workspaces under the old names, for the names upgrade to move); 'rc' a 1.1.0 prerelease
 * (partly converted, HI-2587); 'combwork' 1.1.0 and later (Combwork's names already: the upgrade keeps them and carries
 * the data over as it is). The profile move (scenario 11) is 1.0's alone.
 */
function previousEra(version) {
  if (cmpVersion(version, '1.1.0-0') < 0) return '1.0'
  return cmpVersion(version, '1.1.0') < 0 ? 'rc' : 'combwork'
}
/** Where each era's installer puts the app's exe, which start-app.ps1 starts before the upgrade. */
const ERA_EXE = { '1.0': OLD_EXE, rc: '%LOCALAPPDATA%\\Programs\\Combwork\\Combwork.exe', combwork: '%LOCALAPPDATA%\\Programs\\Combwork\\Combwork.exe' }
/** Git for Windows' folder (the one with cmd\git.exe): --git, else that of the git.exe on the PATH; null without one. */
function gitRoot(opt) {
  const ok = d => !!d && fs.existsSync(path.join(d, 'cmd', 'git.exe'))
  if (opt) return ok(path.resolve(opt)) ? path.resolve(opt) : null
  let found = ''
  try { found = execFileSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true, timeout: timing('spawn.hang') }).split(/\r?\n/)[0].trim() } catch { /* none */ }
  // git.exe is in <root>\cmd (or <root>\bin, <root>\mingw64\bin): the root is the folder above it holding cmd\git.exe.
  if (!found) return null
  for (let d = path.dirname(found); d !== path.dirname(d); d = path.dirname(d)) if (ok(d)) return d
  return null
}
const isInside = (child, parent) => { const r = path.relative(parent, child); return !!r && !r.startsWith('..') && !path.isAbsolute(r) }

// Windows refusing an installer under an App Control policy: in a Sandbox where Smart App Control enforces, every
// unsigned installer. Nothing after it can be checked, so that Sandbox's scenarios are NOT RUN with one reason rather
// than dozens of failures. The runner itself only reads the policy (reg query); with --smart-app-control off it asks
// the server to turn it off inside the Sandbox (sandbox_start's smartAppControl), never on the host.
// PowerShell wraps the error at the console width, anywhere in the text (" \r\n" seen mid-sentence): match without spaces.
const blocked = text => /AnApplicationControlpolicyhasblockedthisfile/i.test(String(text).replace(/\s+/g, ''))
/** A Sandbox's scenarios that couldn't run: message is the reason (the same for every installer), installer the file. */
class NotRun extends Error {
  constructor(reason, installer) { super(reason); this.installer = installer }
}
/** Why the run can't check an installer the policy refused, in one line. */
function blockedReason(sac) {
  return sac === 1
    ? 'Smart App Control in the Sandbox blocks unsigned installers (VerifiedAndReputablePolicyState = 1): sign the installer, or run the checks with --smart-app-control off.'
    : `An Application Control policy in the Sandbox blocks the installer (Smart App Control state: ${sac ?? 'unknown'}): sign the installer, or check on a machine without that policy.`
}
/** Why the run can't check an installer when --smart-app-control off didn't take, in one line. */
const notOffReason = sac => `Smart App Control was to be turned off in the Sandbox (--smart-app-control off), but it reads ${sac ?? 'unknown'} (VerifiedAndReputablePolicyState), not 0: the installers weren't run.`
/** report.json → meta.smartAppControl: the state read in the Sandbox, and whether the option changed it. */
const sacMeta = (state, off) => ({ state, option: off ? 'off' : 'keep', note: !off ? 'left as Windows set it (read only)' : state === 0 ? 'turned off by option' : 'asked off by option, but not off' })

// Logging never throws: a full disk or a locked log must not stop a cleanup (found in review).
let logFile = null
let logSink = line => { console.log(line); if (logFile) fs.appendFileSync(logFile, line + '\n') }
const log = (...a) => { try { logSink(`[${new Date().toISOString().slice(11, 19)}] ${a.join(' ')}`) } catch { /* the run goes on; the report is written at the end */ } }

/** The one folder, below a drive root, holding both installers (mapped read-only at C:\build). Throws why there is none. */
function buildRoot(installer, ...previous) {
  let root = path.dirname(path.resolve(installer))
  for (const p of previous.filter(Boolean)) {
    const prev = path.resolve(p)
    if (path.parse(root).root.toLowerCase() !== path.parse(prev).root.toLowerCase()) throw new Error(`The installers are on different drives (${path.parse(root).root} and ${path.parse(prev).root}): put both under one folder.`)
    while (!isInside(prev, root)) {
      const up = path.dirname(root)
      if (up === root) break
      root = up
    }
  }
  if (path.parse(root).root === root) throw new Error(`The installers' only common folder is the drive root (${root}): put both under one folder, which is mapped read-only into the Sandbox.`)
  return root
}

/** Reads the options and finds the installers. Throws (before any Sandbox starts) on anything wrong. */
function plan(argv) {
  const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d }
  const only = opt('--only')
  if (only !== undefined && !KINDS.includes(only)) throw new Error(`--only is ${KINDS.join(' or ')}, not "${only}"`)
  const sac = opt('--smart-app-control')
  if (argv.includes('--smart-app-control') && sac !== 'off') throw new Error(`--smart-app-control takes only "off" (turned off inside the Sandbox; leave it out to keep Windows' setting), not ${sac === undefined ? 'nothing' : `"${sac}"`}`)
  const shotFault = opt('--shot-fault')
  if (argv.includes('--shot-fault') && shotFault !== 'minimise') throw new Error(`--shot-fault takes only "minimise" (each window minimised before its screenshot, HI-3459), not ${shotFault === undefined ? 'nothing' : `"${shotFault}"`}`)
  const repo = path.resolve(opt('--repo', process.env.CW_REPO || REPO))
  const serverOpt = opt('--server', process.env.WSB_SERVER)
  const serverJs = serverOpt ? path.resolve(serverOpt) : serverCandidates(repo).find(f => fs.existsSync(f))
  if (!serverJs) throw new Error(`No windows-sandbox server found (looked in ${serverCandidates(repo).join(' and ')}): pass --server <its server.js> (or WSB_SERVER), or install it from Combwork's MCP catalogue`)
  if (!fs.existsSync(serverJs)) throw new Error(`--server ${serverJs} doesn't exist: name the windows-sandbox server's server.js`)
  const installer = opt('--installer') && path.resolve(opt('--installer'))
  // The edge cases' second installer (HI-2460): built with CW_TEST_SHORT_LEGACY_WAIT=1, its legacy-mutex wait 20 s.
  const short = opt('--short') && path.resolve(opt('--short'))
  if (!installer || !fs.existsSync(installer) || !versionOf(installer)) throw new Error("--installer must name an existing Combwork-Setup-<version>.exe (or 1.0's name for it, before HI-2458)")
  // By default the release checks' four kinds (the clean install's since HI-2592, the app's profile move since HI-2602); the install by hand over the previous release (manual, HI-2460) and the
  // edge cases (edges) run when asked for (--only).
  // A release candidate given (HI-2587): its upgrade too, by default.
  const previousRc = opt('--previous-rc') && path.resolve(opt('--previous-rc'))
  if (previousRc && (!fs.existsSync(previousRc) || !versionOf(previousRc))) throw new Error('--previous-rc must name an existing Combwork-Setup-<version>.exe of a release candidate')
  if (only === 'upgrade-rc' && !previousRc) throw new Error("--only upgrade-rc needs --previous-rc <a release candidate's installer>")
  const ran = only ? [only] : ['fresh', 'upgrade', 'clean', 'profile-move', ...(previousRc ? ['upgrade-rc'] : [])]
  let previous = opt('--previous') && path.resolve(opt('--previous'))
  const overOld = ran.includes('upgrade') || ran.includes('manual') || ran.includes('edges') || ran.includes('profile-move')
  if (ran.includes('edges') && (!short || !fs.existsSync(short))) throw new Error('--only edges needs --short <an installer built with CW_TEST_SHORT_LEGACY_WAIT=1> (on the same drive as --installer: their common folder is mapped)')
  if (!previous && overOld) {
    const dist = path.join(repo, 'dist')
    const cands = fs.existsSync(dist) ? fs.readdirSync(dist).filter(f => versionOf(f)).map(f => path.join(dist, f)).filter(f => f.toLowerCase() !== installer.toLowerCase()) : []
    previous = cands.sort((a, b) => cmpVersion(versionOf(b), versionOf(a)))[0]
    if (!previous) throw new Error(`No previous installer in ${dist}: pass --previous`)
  }
  if (previous && (!fs.existsSync(previous) || !versionOf(previous))) throw new Error("--previous must name an existing Combwork-Setup-<version>.exe (or 1.0's name for it, before HI-2458)")
  const era = previous ? previousEra(versionOf(previous)) : null
  // The profile move is 1.0 → 1.1's (HI-2602): from a later release there is no 1.0 profile to move, so it isn't run.
  const skipped = {}
  if (era && era !== '1.0' && ran.includes('profile-move')) {
    if (only === 'profile-move') throw new Error(`--only profile-move needs a 1.0 previous release (${OLD_SETUP}-1.0.0.exe): the profile move is 1.0's, and ${path.basename(previous)} is ${versionOf(previous)}`)
    ran.splice(ran.indexOf('profile-move'), 1)
    skipped['profile-move'] = `not run: the profile move (scenario 11) is 1.0's, and the previous release is ${versionOf(previous)}; run it with --only profile-move --previous ${OLD_SETUP}-1.0.0.exe`
  }
  if (era && era !== '1.0' && ran.includes('edges')) throw new Error(`--only edges needs a 1.0 previous release (${OLD_SETUP}-1.0.0.exe): its cases are over the 1.0 app, and ${path.basename(previous)} is ${versionOf(previous)}`)
  const upgrade = overOld
  const fromRc = ran.includes('upgrade-rc')
  // Scenario 10's era, from the release candidate's version as scenario 4's is from --previous's (HI-2834).
  const rcEra = fromRc ? previousEra(versionOf(previousRc)) : null
  // The short-wait installer is mapped too (HI-3634): from another folder, outside the others' root, its guest path was
  // C:\build\..\… and edges.ps1 stopped at case 8.2.
  const edgesShort = ran.includes('edges') ? short : null
  const root = buildRoot(installer, upgrade ? previous : null, fromRc ? previousRc : null, edgesShort)
  const buildInfo = (() => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(installer), 'build-info.json'), 'utf8')) } catch { return null } })()
  const sha = f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
  const guest = f => 'C:\\build\\' + path.relative(root, f)
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-')
  return {
    repo,
    serverJs,
    ran,
    installer,
    previous: upgrade ? previous : null,
    previousEra: upgrade ? era : null,
    skipped,
    root,
    buildInfo,
    app: appNames(),
    sameInstaller: upgrade && sha(installer) === sha(previous),
    guestInstaller: guest(installer),
    guestPrevious: upgrade ? guest(previous) : null,
    previousRc: fromRc ? previousRc : null,
    guestPreviousRc: fromRc ? guest(previousRc) : null,
    previousRcEra: rcEra,
    guestShort: edgesShort ? guest(edgesShort) : null,
    report: path.resolve(opt('--report', path.join(process.env.LOCALAPPDATA, 'combwork-test', 'sandbox-reports', stamp))),
    waitMin: Number(opt('--wait-min', 0)),
    sacOff: sac === 'off',
    shotFault: shotFault || null,
    // Git for the clean install's project, and for the git project (and its slot) an upgrade from 1.1 on seeds.
    git: ran.includes('clean') || (upgrade && era === 'combwork' && (ran.includes('upgrade') || ran.includes('manual'))) || rcEra === 'combwork' ? gitRoot(opt('--git')) : null
  }
}

/**
 * Runs body(srv) in a fresh Sandbox and always stops it. The owned id is taken before anything that can fail, and
 * close plus the id's confirm-and-retry run in a finally of their own, whatever the logging or the body did.
 * Resolves { id, cleanup: 'ok' } or throws; a cleanup that can't be confirmed throws with err.leftRunning = id.
 * `roots` are the MCP roots the client gives the server: the build folder must be under one. `serverJs` and `env` start
 * the server.
 */
async function inSandbox({ serverJs, env }, label, startArgs, body, roots) {
  const srv = server(serverJs, env, { roots })
  let id = null
  let bodyError = null
  try {
    const st = await srv.call('sandbox_start', startArgs)
    id = (/Started Sandbox (\S+),/.exec(st.text) || [])[1] || null
    log(`${label}: ${st.text.split('\n')[0]}`)
    if (st.isError || !id) throw new Error(`sandbox_start failed: ${st.text}`)
    if (!/User session ready/.test(st.text)) throw new Error(`no user session: ${st.text}`)
    await body(srv)
  } catch (e) {
    bodyError = e
  }
  // The cleanup runs whatever happened above; nothing in it is skipped by an error before it.
  let stopError = null
  try {
    const stop = await srv.call('sandbox_stop').catch(e => ({ text: e.message, isError: true }))
    log(`${label}: ${stop.text.split('\n')[0]}`)
  } catch (e) {
    stopError = e
  }
  await srv.close().catch(() => {})
  if (id) {
    let gone = false
    try { gone = !(await list()).includes(id) } catch { /* unknown: stop it */ }
    if (!gone) {
      const r = await stopConfirmed(id)
      if (!r.ok) {
        log(`${label}: CLEANUP NOT CONFIRMED: Sandbox ${id} may still be running`)
        throw Object.assign(new Error(`CLEANUP NOT CONFIRMED: Sandbox ${id} may still be running${bodyError ? ` (after: ${bodyError.message})` : ''}`, { cause: bodyError || stopError || undefined }), { leftRunning: id })
      }
      log(`${label}: fallback stop of ${id} confirmed`)
    }
  }
  if (stopError) throw stopError
  if (bodyError) throw bodyError
  return { id, cleanup: 'ok' }
}

/** The steps one Sandbox's body uses. Each records { scenario, what, ok, detail } in ctx.steps: the report needs all ok. */
function steps(srv, ctx) {
  const record = (scenario, what, ok, detail) => { ctx.steps.push({ scenario, what, ok: !!ok, detail: ok ? undefined : String(detail).slice(0, 600) }); return ok }
  const run = async (scenario, what, command, { as = 'user', timeoutSec = 300 } = {}) => {
    const r = await srv.call('sandbox_run', { command, as, timeoutSec })
    log(`${what}: ${r.text.split('\n')[0]}${r.isError ? ` (${r.text.slice(0, 300).replace(/\s+/g, ' ')})` : ''}`)
    record(scenario, what, !r.isError && /^exit 0\b/.test(r.text), r.text.slice(0, 600))
    return r
  }
  const ps = (scenario, what, script, args, o) => run(scenario, what, `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${INSIDE}\\${script} ${args}`, o)
  // `era`: what the release before the upgrade left (previousEra), for the upgrade's steps.
  // --shot-fault reaches drive.cjs as CW_SANDBOX_SHOT_FAULT (a test of its screenshot recovery, HI-3459).
  const drive = (scenario, what, step, prefix, timeoutSec = 420, era = '') => run(scenario, what, `${ctx.shotFault ? `set "CW_SANDBOX_SHOT_FAULT=${ctx.shotFault}" && ` : ''}C:\\tools\\node\\node.exe ${INSIDE}\\drive.cjs ${step} ${prefix}${era ? ` ${era}` : ''}`, { timeoutSec })
  /** Smart App Control's state in this Sandbox, read only; logged and kept for the reason if an install is blocked. */
  const readSac = async () => {
    const r = await srv.call('sandbox_run', { command: SAC_QUERY, as: 'user', timeoutSec: 30 }).catch(e => ({ text: e.message }))
    ctx.sac = sacState(r.text)
    log(`Smart App Control in the Sandbox: ${ctx.sac ?? 'not read'}${ctx.sacOff ? ' (to be off by option)' : ''}`)
  }
  /**
   * Runs an installer through install.ps1; one refused by an App Control policy ends this Sandbox's scenarios: NOT RUN.
   * With --smart-app-control off, the state is read again first and must be 0, or the installer isn't run: NOT RUN.
   */
  const install = async (scenario, what, exe, args, o) => {
    if (ctx.sacOff) {
      await readSac()
      if (ctx.sac !== 0) throw new NotRun(notOffReason(ctx.sac), exe.split('\\').pop())
    }
    const r = await ps(scenario, what, 'install.ps1', `-Exe "${exe}" ${args}`, o)
    if (blocked(r.text)) throw new NotRun(blockedReason(ctx.sac), exe.split('\\').pop())
    return r
  }
  const desktop = async (scenario, name) => {
    const r = await srv.call('sandbox_screenshot')
    const img = r.content.find(c => c.type === 'image')
    if (img) { fs.writeFileSync(path.join(ctx.report, `${name}.jpg`), Buffer.from(img.data, 'base64')); ctx.shots.push(`${name}.jpg`) }
    record(scenario, `desktop screenshot ${name}`, !!img, r.text)
  }
  /** Everything the scenarios wrote with these prefixes, from the top of C:\out: JSON into files, PNGs into the report. */
  const collect = async (scenario, prefixes) => {
    const listing = await srv.call('sandbox_collect')
    if (!record(scenario, `collect ${prefixes.join(', ')}`, !listing.isError, listing.text)) return
    const names = listing.text.split('\n').filter(l => l.startsWith('- ') && !l.endsWith(')')).map(l => l.slice(2)).filter(n => prefixes.some(p => n.startsWith(p)))
    for (const n of names) {
      const r = await srv.call('sandbox_collect', { paths: [n], maxBytes: 8 * 1024 * 1024, maxTotalBytes: 8 * 1024 * 1024 })
      const img = r.content.find(c => c.type === 'image')
      if (img) { fs.writeFileSync(path.join(ctx.report, n), Buffer.from(img.data, 'base64')); ctx.shots.push(n); continue }
      if (!n.endsWith('.json')) continue
      const key = n.replace(/\.json$/, '')
      try { ctx.files[key] = JSON.parse(r.text.slice(r.text.indexOf('\n') + 1).replace(/^\uFEFF/, '')) } catch (e) { ctx.files[`${key}:error`] = `unreadable: ${e.message}` }
    }
  }
  return { run, ps, drive, desktop, collect, record, readSac, install }
}

const SCENARIO_OF = { fresh: 1, upgrade: 4, manual: 7, edges: 8, clean: 9, 'upgrade-rc': 10, 'profile-move': 11 }
// How long Settings gets to open inside the Sandbox before its screenshot (nothing there to wait on from the host:
// the timing file's sandbox.settingsOpenMs, a pace); the unit tests, whose fake server shows nothing, set it to 0.
const SETTINGS_OPEN_MS = Number(process.env.CW_SANDBOX_TEST_SETTINGS_MS ?? timing('sandbox.settingsOpenMs'))

async function main(argv) {
  const t0 = Date.now()
  let p
  try { p = plan(argv) } catch (e) { console.error(`NOT RUN: ${e.message}`); return 2 }
  fs.mkdirSync(p.report, { recursive: true })
  logFile = path.join(p.report, 'run.log')
  const problem = hostProblem()
  if (problem) { log('NOT RUN:', problem); return 2 }
  for (const [kind, why] of Object.entries(p.skipped)) log(`${kind}: ${why}`)
  log(`installer ${p.installer} (${versionOf(p.installer)}); previous ${p.previous ? `${p.previous} (${p.previousEra})` : '-'}${p.previousRc ? `; release candidate ${p.previousRc} (${p.previousRcEra})` : ''}; build folder ${p.root}; server ${p.serverJs}; report ${p.report}${p.sacOff ? '; Smart App Control: off inside the Sandbox, by option' : ''}${p.shotFault ? `; shot fault: ${p.shotFault} (a test of the driver, not a release check)` : ''}`)
  for (const t0w = Date.now(); ;) {
    let ids
    try { ids = await list() } catch (e) { log('NOT RUN:', e.message); return 2 }
    if (!ids.length) break
    if (Date.now() - t0w >= p.waitMin * 60_000) { log(`NOT RUN: another Sandbox is running (${ids.join(', ')}), not ours`); return 2 }
    log('waiting for another Sandbox to finish:', ids.join(', '))
    await new Promise(r => setTimeout(r, timing('sandbox.otherPollMs')))
  }
  // The server's environment: the run context's allowlist (nothing else of this shell's: tests/e2e/runContext.cjs) and
  // its settings. WSB_STUB and WSB_STUB_STATE only ever come from the unit tests (tests/sandboxChecks.test.ts).
  const srvOpts = {
    serverJs: p.serverJs,
    env: childEnv({
      WSB_MCP_ENABLED: '1',
      WSB_ALLOWED_ROOTS: '', // the build folder comes as an MCP root (inSandbox), not from the config
      WSB_ROOTS_FROM_CWD: '',
      WSB_TOOL_DIRS: [`node=${path.dirname(process.execPath)}`, `playwright=${path.join(REPO, 'node_modules', 'playwright-core')}`, `combwork-tests=${path.join(REPO, 'tests')}`, ...(p.git ? [`git=${p.git}`] : [])].join(';'),
      WSB_SANDBOX_ROOT: process.env.CW_SANDBOX_CHECKS_ROOT || SANDBOX_ROOT,
      WSB_STUB: process.env.WSB_STUB,
      WSB_STUB_STATE: process.env.WSB_STUB_STATE
    })
  }
  const ctx = { report: p.report, files: {}, shots: [], steps: [], timings: {}, leftRunning: [], notRun: {}, sac: null, sacOff: p.sacOff, shotFault: p.shotFault }
  const start = { build: p.root, network: false, session: true, tools: ['node', 'playwright', 'combwork-tests'], maxMinutes: 30, ...(p.sacOff ? { smartAppControl: 'off' } : {}) }
  const time = async (k, fn) => { const t = Date.now(); const r = await fn(); ctx.timings[k] = `${((Date.now() - t) / 1000).toFixed(1)} s`; return r }
  const overPrevious = async (srv, n, pre, args, from = { installer: p.guestPrevious, era: p.previousEra }) => {
    const s = steps(srv, ctx)
    await s.readSac()
    // From 1.1 on, the seeded workspace's project is a git repository (its slot a worktree): this machine's Git, mapped.
    if (from.era === 'combwork' && !p.git) s.record(n, `${n}. Git for the seeded git project, mapped from this machine`, false, 'no Git for Windows found here (git.exe on the PATH, or --git <its folder>)')
    await time(`${n}. previous release install`, () => s.install(n, `${n}. install previous`, from.installer, `-Arguments "/S" -Name ${pre}-prev`, { timeoutSec: 300 }))
    await s.drive(n, `${n}. change settings`, 'mark', `${pre}-mark`, 600, from.era)
    await s.desktop(n, `${pre}-desktop-before`)
    // The previous release running as the new installer starts, as when its updater runs it (or a user didn't quit it):
    // its exact main process up with a window first (start-app.ps1 fails the step otherwise), then the installer.
    await s.ps(n, `${n}. start the previous release, running with a window`, 'start-app.ps1', `-Exe "${ERA_EXE[from.era]}" -Name ${pre}-prev-started`, { timeoutSec: 120 })
    await time(`${n}. install over it (${args})`, () => s.install(n, `${n}. install new`, p.guestInstaller, `-Arguments "${args}" -Name ${pre}-new`, { timeoutSec: 300 }))
    await s.drive(n, `${n}. after the upgrade`, 'after-upgrade', `${pre}-after`, 420, from.era)
    await s.desktop(n, `${pre}-desktop-after`)
    // A notification from the upgraded app, its banner on the desktop (HI-2460: it shows Combwork's name and icon).
    await s.drive(n, `${n}. a notification`, 'notify', `${pre}-notify`)
    await s.desktop(n, `${pre}-toast`)
    await s.collect(n, [pre])
  }
  const bodies = {
    fresh: async srv => {
      const s = steps(srv, ctx)
      await s.readSac()
      await time('1. silent install', () => s.install(1, '1. install', p.guestInstaller, '-Arguments "/S" -Name s1', { timeoutSec: 300 }))
      await s.desktop(1, 's1-desktop')
      await s.run(1, '1. open Installed apps', 'start "" ms-settings:appsfeatures', { timeoutSec: 30 })
      await new Promise(r => setTimeout(r, SETTINGS_OPEN_MS))
      await s.desktop(1, 's1-installed-apps')
      await s.run(1, '1. close Settings', 'powershell.exe -NoProfile -Command "Get-Process SystemSettings -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.Id -Force }"', { timeoutSec: 30 })
      await time('1-2. first run, Provider Setup, both themes', () => s.drive(2, '1-2. first run', 'first-run', 's1'))
      await time('3. a CLI appears while Combwork runs', () => s.drive(3, '3. CLI appears', 'cli-appears', 's3'))
      await time('6. a new workspace', () => s.drive(6, '6. new workspace', 'workspace', 's6'))
      await time('5. silent uninstall', () => s.ps(5, '5. uninstall', 'install.ps1', `-Exe "%LOCALAPPDATA%\\Programs\\${p.app.exeName}\\Uninstall ${p.app.exeName}.exe" -Arguments "/S" -Name s5 -Uninstall`, { timeoutSec: 300 }))
      await s.desktop(5, 's5-desktop')
      await s.collect(5, ['s1', 's3', 's5', 's6'])
    },
    // Over the previous release, with it running (HI-2460: the installer must close it, then remove it): as its updater
    // runs the new installer (scenario 4) and as a user installs it by hand (7).
    upgrade: srv => overPrevious(srv, 4, 's4', '--updated /S --force-run'),
    manual: srv => overPrevious(srv, 7, 's7', '/S --force-run'),
    // Over a release candidate, installed as Combwork already: from a 1.1 RC the names upgrade from a partly converted install
    // (HI-2587); from a later one, its workspace carried over as it was (HI-2834), by its era.
    'upgrade-rc': srv => overPrevious(srv, 10, 's10', '--updated /S --force-run', { installer: p.guestPreviousRc, era: p.previousRcEra }),
    // The installer's edge cases over the 1.0 app (edges.ps1), then a notification under the new app ID (HI-2460).
    // HI-2592, the rename's acceptance test: a Windows that never had Combwork or the app before it, the build installed, used as a new
    // user would (drive.cjs clean), quit, then every place it wrote or shows searched for the old name (inside/clean-scan.cjs).
    clean: async srv => {
      const s = steps(srv, ctx)
      await s.readSac()
      if (!p.git) s.record(9, '9. Git for the git project, mapped from this machine', false, 'no Git for Windows found here (git.exe on the PATH, or --git <its folder>)')
      await s.run(9, '9. what HKCU says of the old name before the install', `C:\\tools\\node\\node.exe ${INSIDE}\\clean-scan.cjs baseline s9`, { timeoutSec: 300 })
      await time('9. silent install', () => s.install(9, '9. install', p.guestInstaller, '-Arguments "/S" -Name s9', { timeoutSec: 300 }))
      await s.desktop(9, 's9-desktop')
      await time("9. a new user's first session", () => s.drive(9, '9. first session', 'clean', 's9', 900))
      await time('9. the search for the old name', () => s.run(9, '9. search for the old name', `C:\\tools\\node\\node.exe ${INSIDE}\\clean-scan.cjs scan s9`, { timeoutSec: 900 }))
      await s.collect(9, ['s9'])
    },
    // HI-2602: over the 1.0 app, a file in its local profile folder held as the installer runs, so the installer
    // can't move that folder; the app then refuses to start while it is held, and moves it itself once it isn't
    // (profileFolders.ts, HI-2594). Its own Sandbox: it needs a 1.0 profile no other scenario has moved.
    'profile-move': async srv => {
      const s = steps(srv, ctx)
      await s.readSac()
      await time('11. previous release install', () => s.install(11, '11. install previous', p.guestPrevious, '-Arguments "/S" -Name s11-prev', { timeoutSec: 300 }))
      await time('11. the profile move, held then let go', () => s.ps(11, '11. the profile move (profile-move.ps1)', 'profile-move.ps1', `-New "${p.guestInstaller}"`, { timeoutSec: 1200 }))
      await s.desktop(11, 's11-desktop')
      await s.collect(11, ['s11'])
    },
    edges: async srv => {
      const s = steps(srv, ctx)
      await s.readSac()
      await time('8. edge cases', () => s.ps(8, '8. edge cases (edges.ps1)', 'edges.ps1', `-Prev "${p.guestPrevious}" -New "${p.guestInstaller}" -Short "${p.guestShort}"`, { timeoutSec: 1500 }))
      await s.drive(8, '8. a notification', 'notify', 's8')
      await s.desktop(8, 's8-desktop')
      await s.collect(8, ['edges', 's8'])
    }
  }
  for (const kind of p.ran) {
    const before = ctx.steps.length
    // One Sandbox at a time: once a Sandbox's stop couldn't be confirmed it may still be running, so no other starts.
    // The kinds left are failed steps (never a silent gap), and the report's CLEANUP check names the Sandbox.
    if (ctx.leftRunning.length) {
      const detail = `not started: Sandbox ${ctx.leftRunning.join(', ')} may still be running, and only one runs at a time`
      log(`${kind}: ${detail}`)
      ctx.steps.push({ scenario: SCENARIO_OF[kind], what: `${kind} Sandbox`, ok: false, detail })
      continue
    }
    try {
      const withGit = !!p.git && (kind === 'clean' || ((kind === 'upgrade' || kind === 'manual') && p.previousEra === 'combwork') || (kind === 'upgrade-rc' && p.previousRcEra === 'combwork'))
      await inSandbox(srvOpts, kind, withGit ? { ...start, tools: [...start.tools, 'git'] } : start, bodies[kind], [p.root])
    } catch (e) {
      if (e instanceof NotRun) {
        // Its steps so far go too: the scenarios weren't checked, so nothing in them passed or failed.
        ctx.steps.splice(before)
        ctx.notRun[kind] = { reason: e.message, installer: e.installer }
        // Progress only: the run's one NOT RUN line, with the reason, is the verdict at the end.
        log(`${kind}: Windows refused ${e.installer}; its scenarios are skipped`)
        continue
      }
      log(`${kind}: ERROR: ${e.message}`)
      ctx.steps.push({ scenario: SCENARIO_OF[kind], what: `${kind} Sandbox`, ok: false, detail: e.message })
      if (e.leftRunning) ctx.leftRunning.push(e.leftRunning)
    }
  }

  const meta = {
    date: new Date().toISOString(),
    installer: path.basename(p.installer),
    installerPath: p.installer,
    installerVersion: versionOf(p.installer),
    buildInfo: p.buildInfo,
    server: p.serverJs,
    app: p.app,
    previous: p.previous && path.relative(p.root, p.previous),
    previousVersion: p.previous && versionOf(p.previous),
    previousEra: p.previousEra,
    skipped: p.skipped,
    previousRc: p.previousRc && path.relative(p.root, p.previousRc),
    previousRcVersion: p.previousRc && versionOf(p.previousRc),
    previousRcEra: p.previousRcEra,
    sameInstaller: p.sameInstaller,
    hostBuild: os.release(),
    ran: p.ran,
    minutes: ((Date.now() - t0) / 60_000).toFixed(1),
    timings: ctx.timings,
    shots: ctx.shots,
    steps: ctx.steps,
    leftRunning: ctx.leftRunning,
    notRun: ctx.notRun,
    git: p.git,
    smartAppControl: sacMeta(ctx.sac, p.sacOff),
    shotFault: p.shotFault
  }
  const result = evaluate(meta, ctx.files)
  fs.writeFileSync(path.join(p.report, 'report.json'), JSON.stringify(result, null, 2))
  fs.writeFileSync(path.join(p.report, 'report.md'), markdown(result))
  log(`${verdict(result)}; ${path.join(p.report, 'report.md')}`)
  return result.failed ? 1 : result.notRun.length ? 2 : 0
}

if (require.main === module) {
  require('../testArea.cjs').assertReady() // not before the test area's move (HI-2590)
  main(process.argv.slice(2)).then(code => { process.exitCode = code }, e => { log('ERROR:', e.stack || e); process.exitCode = 2 })
}
// For tests.
module.exports = { buildRoot, plan, main, serverCandidates, mainCheckout, inSandbox, sacState, blockedReason, cmpVersion, previousEra, ERA_EXE, setLogSink: fn => { logSink = fn } }
