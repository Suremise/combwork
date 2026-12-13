// The real OpenCode suites' logging proxy to the PC's local Ollama, or another local server (upstreamChoice, HI-3660)
// (opencodereal.cjs, opencodereal-dirs.cjs; HI-2758's proxy.cjs): each request's method, path, model and status, when it
// ended and how, never a prompt or a header.
const http = require('http')

// HI-3640: the most a model request may generate (the proxy sets max_tokens to it when it is missing or larger). OpenCode
// 2.2.6 sends none on a turn's first request, and there qwen3:8b once generated 81,920 tokens in one request (13m50s at
// full speed, its context of 8192 shifting its instructions out), so the turn never ended. The most a request of these
// suites' turns generated in Ollama's log was 2,065 (p99 1,501, of 297); with a fresh session's ~4,200-token prompt this
// keeps a request within the context. A bound on what the model writes, not on how long anything takes.
const OUTPUT_CAP = 3072

/** A request's line for a suite's log: when it went out, how long it took (or that it hadn't ended), how it ended. */
const requestLine = (r) => `${r.at.slice(11, 19)} ${r.ms === null ? `still running after ${Math.round((Date.now() - Date.parse(r.at)) / 1000)} s` : `${r.ms} ms`}, ${r.ended ?? 'open'}, finish ${r.finish ?? '?'}, ${r.outTokens ?? '?'} tokens out, max_tokens ${r.maxTokens ?? 'none'}${r.cappedTo ? ` (capped to ${r.cappedTo})` : ''}${r.effortForwarded ? `, reasoning_effort ${r.effortSent ?? 'none given'} forwarded as ${r.effortForwarded}` : ''}`

/**
 * The tools a model request offers the model (HI-3661): their names, in order, or null when it offers none (a title
 * request). Names only, never their descriptions or anything the model was sent.
 */
const toolNames = (json) => (Array.isArray(json?.tools) && json.tools.length ? json.tools.map((t) => t?.function?.name ?? t?.name).filter((n) => typeof n === 'string') : null)

/** The default upstream: the PC's local Ollama, with qwen3:8b. */
const OLLAMA = { host: '127.0.0.1', port: 11434, model: 'qwen3:8b' }

/**
 * HI-3660: the local server the suites' model turns go to, from the runner's environment (runContext PASS_ENV). Neither
 * set: Ollama with qwen3:8b. CW_TEST_OPENCODE_UPSTREAM (`127.0.0.1:<port>`, or `localhost:<port>`) names another local
 * OpenAI-compatible server, and then CW_TEST_OPENCODE_MODEL its model (it must be given: no guess at another server's
 * names); CW_TEST_OPENCODE_MODEL alone picks another Ollama model. `{ host, port, model, ollama, label }`, or `{ error }`
 * for a value the suites won't run with (a remote host would be a network call these suites never make).
 */
function upstreamChoice(env = process.env) {
  const up = String(env.CW_TEST_OPENCODE_UPSTREAM ?? '').trim()
  const model = String(env.CW_TEST_OPENCODE_MODEL ?? '').trim()
  if (!up) {
    const m = model || OLLAMA.model
    return { host: OLLAMA.host, port: OLLAMA.port, model: m, ollama: true, label: `${m} on Ollama at ${OLLAMA.host}:${OLLAMA.port}` }
  }
  const hp = /^(?:http:\/\/)?(127\.0\.0\.1|localhost):(\d{1,5})\/?$/i.exec(up)
  if (!hp || Number(hp[2]) < 1 || Number(hp[2]) > 65535) return { error: `CW_TEST_OPENCODE_UPSTREAM is "${up}": it takes a local server, 127.0.0.1:<port>` }
  if (!model) return { error: `CW_TEST_OPENCODE_UPSTREAM is ${up}: CW_TEST_OPENCODE_MODEL names its model` }
  return { host: '127.0.0.1', port: Number(hp[2]), model, ollama: false, label: `${model} at 127.0.0.1:${hp[2]}` }
}

/** A string as a regular expression matching it literally (the model's name in the TUI's checks). */
const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * What the upstream has: `{ models, efforts }`, or null when it doesn't answer. Ollama's own `/api/tags` for Ollama;
 * otherwise the OpenAI-compatible `/v1/models`, and `efforts` the chosen model's `reasoning.supported_efforts` where the
 * server says them (Basalt does), else null.
 */
const upstreamModels = (choice, timeout) => new Promise((resolve) => {
  const req = http.get({ host: choice.host, port: choice.port, path: choice.ollama ? '/api/tags' : '/v1/models', timeout }, (res) => {
    let b = ''
    res.on('data', (d) => (b += d))
    res.on('end', () => {
      try {
        const j = JSON.parse(b)
        if (choice.ollama) return resolve({ models: j.models.map((m) => m.name), efforts: null })
        const efforts = j.data.find((m) => m.id === choice.model)?.reasoning?.supported_efforts
        resolve({ models: j.data.map((m) => m.id), efforts: Array.isArray(efforts) && efforts.length && efforts.every((e) => typeof e === 'string') ? efforts : null })
      } catch {
        resolve(null)
      }
    })
  })
  req.on('error', () => resolve(null))
  req.on('timeout', () => (req.destroy(), resolve(null)))
})

/**
 * The reasoning_effort forwarded for the one OpenCode sent (HI-3660): unchanged, unless the upstream says which it takes
 * (`efforts`) and that isn't one, or none was sent; then its first. Basalt takes only `none`: it takes `low` without a
 * word and thinks anyway, and a request with none thinks too, so with OUTPUT_CAP it can end thinking with no answer.
 * What OpenCode sent stays in the trace (HI-2767's check is on it).
 */
const forwardedEffort = (sent, efforts) => (Array.isArray(efforts) && efforts.length && !(typeof sent === 'string' && efforts.includes(sent)) ? efforts[0] : sent)

/**
 * Starts the proxy on a free loopback port. `requests` (the suite's trace.requests) gets an entry per request: its phase
 * (`phase()`, the suite's current one), the fields `extra(body)` adds from its JSON, and once known its status, `ms`,
 * `ended` (complete, client closed, upstream error), `finish` (the stream's last finish_reason), `outTokens` and its
 * `maxTokens` as sent (`cappedTo` when the proxy set it to OUTPUT_CAP); and `tools`, the names it offered (toolNames).
 * `changed()` follows each change (the suite's trace written as it grows: a run stopped at the runner's cap keeps it). `efforts` (upstreamModels'), for a server
 * other than Ollama: a reasoning_effort it doesn't take is forwarded as forwardedEffort's (`effortForwarded`, the entry's).
 */
function ollamaProxy({ upstream, requests, phase, extra = () => ({}), changed = () => {}, efforts = null }) {
  upstream = { host: upstream.host, port: upstream.port }
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = Buffer.concat(chunks)
      let json = null
      let maxTokens = null
      let cappedTo = null
      let effortForwarded = null
      let effortSent = null
      try {
        json = JSON.parse(body.toString('utf8'))
        if (Array.isArray(json.messages)) {
          const out = { ...json }
          maxTokens = json.max_tokens ?? json.max_completion_tokens ?? null
          if (typeof maxTokens !== 'number' || maxTokens > OUTPUT_CAP) {
            out.max_tokens = cappedTo = OUTPUT_CAP
            delete out.max_completion_tokens
          }
          const effort = forwardedEffort(json.reasoning_effort, efforts)
          if (effort !== json.reasoning_effort) {
            out.reasoning_effort = effortForwarded = effort
            effortSent = json.reasoning_effort ?? null
          }
          if (cappedTo !== null || effortForwarded !== null) body = Buffer.from(JSON.stringify(out), 'utf8')
        }
      } catch {}
      // extra() reads the request as OpenCode sent it (the reasoning_effort HI-2767 checks), never as forwarded.
      const entry = { at: new Date().toISOString(), phase: phase(), method: req.method, path: req.url, model: json?.model ?? null, tools: toolNames(json), ...extra(json ?? {}), maxTokens, cappedTo, effortForwarded, effortSent, status: null, ms: null, ended: null, finish: null, outTokens: null }
      requests.push(entry)
      changed()
      const t0 = Date.now()
      const done = (how) => {
        if (entry.ms !== null) return
        entry.ms = Date.now() - t0
        entry.ended = how
        changed()
      }
      const headers = { ...req.headers, host: `${upstream.host}:${upstream.port}`, 'content-length': String(body.length) }
      delete headers.authorization
      const up = http.request({ ...upstream, method: req.method, path: req.url, headers }, (ur) => {
        entry.status = ur.statusCode
        res.writeHead(ur.statusCode, ur.headers)
        // The stream's tail only, for its finish_reason and usage: never the text. JSON spaced or not (Basalt's is, HI-3660).
        let tail = ''
        ur.on('data', (d) => {
          tail = (tail + d.toString('utf8')).slice(-8192)
          const f = [...tail.matchAll(/"finish_reason":\s*"(\w+)"/g)].pop()
          if (f) entry.finish = f[1]
          const u = [...tail.matchAll(/"completion_tokens":\s*(\d+)/g)].pop()
          if (u) entry.outTokens = Number(u[1])
        })
        ur.on('end', () => done('complete'))
        ur.pipe(res)
      })
      // OpenCode closing its side (a stop, an interrupt) before the answer ended.
      res.on('close', () => done(res.writableFinished ? 'complete' : 'client closed'))
      up.on('error', (e) => {
        entry.status = 502
        done('upstream error')
        res.writeHead(502)
        res.end(String(e))
      })
      up.end(body)
    })
  })
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => new Promise((c) => (srv.closeAllConnections?.(), srv.close(c))) })))
}

module.exports = { OUTPUT_CAP, OLLAMA, requestLine, toolNames, upstreamChoice, upstreamModels, forwardedEffort, literal, ollamaProxy }
