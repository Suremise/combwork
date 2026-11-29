// The real OpenCode suites' logging proxy to the PC's local Ollama (opencodereal.cjs, opencodereal-dirs.cjs; HI-2758's
// proxy.cjs): each request's method, path, model and status, when it ended and how, never a prompt or a header.
const http = require('http')

// HI-3640: the most a model request may generate (the proxy sets max_tokens to it when it is missing or larger). OpenCode
// 2.2.6 sends none on a turn's first request, and there qwen3:8b once generated 81,920 tokens in one request (13m50s at
// full speed, its context of 8192 shifting its instructions out), so the turn never ended. The most a request of these
// suites' turns generated in Ollama's log was 2,065 (p99 1,501, of 297); with a fresh session's ~4,200-token prompt this
// keeps a request within the context. A bound on what the model writes, not on how long anything takes.
const OUTPUT_CAP = 3072

/** A request's line for a suite's log: when it went out, how long it took (or that it hadn't ended), how it ended. */
const requestLine = (r) => `${r.at.slice(11, 19)} ${r.ms === null ? `still running after ${Math.round((Date.now() - Date.parse(r.at)) / 1000)} s` : `${r.ms} ms`}, ${r.ended ?? 'open'}, finish ${r.finish ?? '?'}, ${r.outTokens ?? '?'} tokens out, max_tokens ${r.maxTokens ?? 'none'}${r.cappedTo ? ` (capped to ${r.cappedTo})` : ''}`

/**
 * Starts the proxy on a free loopback port. `requests` (the suite's trace.requests) gets an entry per request: its phase
 * (`phase()`, the suite's current one), the fields `extra(body)` adds from its JSON, and once known its status, `ms`,
 * `ended` (complete, client closed, upstream error), `finish` (the stream's last finish_reason), `outTokens` and its
 * `maxTokens` as sent (`cappedTo` when the proxy set it to OUTPUT_CAP). `changed()` follows each change (the suite's
 * trace written as it grows: a run stopped at the runner's cap keeps it).
 */
function ollamaProxy({ upstream, requests, phase, extra = () => ({}), changed = () => {} }) {
  const srv = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      let body = Buffer.concat(chunks)
      let json = null
      let maxTokens = null
      let cappedTo = null
      try {
        json = JSON.parse(body.toString('utf8'))
        if (Array.isArray(json.messages)) {
          maxTokens = json.max_tokens ?? json.max_completion_tokens ?? null
          if (typeof maxTokens !== 'number' || maxTokens > OUTPUT_CAP) {
            const capped = { ...json, max_tokens: (cappedTo = OUTPUT_CAP) }
            delete capped.max_completion_tokens
            body = Buffer.from(JSON.stringify(capped), 'utf8')
          }
        }
      } catch {}
      const entry = { at: new Date().toISOString(), phase: phase(), method: req.method, path: req.url, model: json?.model ?? null, ...extra(json ?? {}), maxTokens, cappedTo, status: null, ms: null, ended: null, finish: null, outTokens: null }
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
        // The stream's tail only, for its finish_reason and usage: never the text.
        let tail = ''
        ur.on('data', (d) => {
          tail = (tail + d.toString('utf8')).slice(-8192)
          const f = [...tail.matchAll(/"finish_reason":"(\w+)"/g)].pop()
          if (f) entry.finish = f[1]
          const u = [...tail.matchAll(/"completion_tokens":(\d+)/g)].pop()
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

module.exports = { OUTPUT_CAP, requestLine, ollamaProxy }
