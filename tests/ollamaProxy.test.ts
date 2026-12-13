import { createRequire } from 'module'
import http from 'http'
import type { AddressInfo } from 'net'
import { describe, expect, it } from 'vitest'
import { timing } from './timing.cjs'

// The real OpenCode suites' upstream choice and proxy (HI-3660): another local server than Ollama, picked by the run's
// environment, and the reasoning_effort it takes forwarded while the trace keeps what OpenCode sent (HI-2767's check).
const require = createRequire(import.meta.url)
type Choice = { host?: string; port?: number; model?: string; ollama?: boolean; label?: string; error?: string }
type Entry = Record<string, unknown>
const px = require('./e2e/ollamaProxy.cjs') as {
  OUTPUT_CAP: number
  upstreamChoice: (env: Record<string, string | undefined>) => Choice
  forwardedEffort: (sent: unknown, efforts: string[] | null) => unknown
  literal: (s: string) => string
  toolNames: (json: unknown) => string[] | null
  upstreamModels: (choice: Choice, timeout: number) => Promise<{ models: string[]; efforts: string[] | null } | null>
  ollamaProxy: (o: { upstream: Choice; requests: Entry[]; phase: () => string; extra?: (j: Record<string, unknown>) => Entry; efforts?: string[] | null }) => Promise<{ port: number; close: () => Promise<void> }>
}

describe('upstreamChoice (HI-3660)', () => {
  it("is Ollama's qwen3:8b with neither variable set, and another Ollama model with the model alone", () => {
    expect(px.upstreamChoice({})).toEqual({ host: '127.0.0.1', port: 11434, model: 'qwen3:8b', ollama: true, label: 'qwen3:8b on Ollama at 127.0.0.1:11434' })
    expect(px.upstreamChoice({ CW_TEST_OPENCODE_MODEL: 'qwen3:14b' })).toMatchObject({ port: 11434, model: 'qwen3:14b', ollama: true })
  })
  it('takes another local server with its model', () => {
    expect(px.upstreamChoice({ CW_TEST_OPENCODE_UPSTREAM: '127.0.0.1:8080', CW_TEST_OPENCODE_MODEL: 'gemma4-12b' })).toEqual({ host: '127.0.0.1', port: 8080, model: 'gemma4-12b', ollama: false, label: 'gemma4-12b at 127.0.0.1:8080' })
    expect(px.upstreamChoice({ CW_TEST_OPENCODE_UPSTREAM: 'http://localhost:8080/', CW_TEST_OPENCODE_MODEL: 'm' })).toMatchObject({ host: '127.0.0.1', port: 8080, ollama: false })
  })
  it('refuses a remote server, a bad port, or a server without its model', () => {
    for (const up of ['example.com:8080', '10.0.0.2:8080', '127.0.0.1', '127.0.0.1:0', '127.0.0.1:70000', '127.0.0.1:8080/v1']) expect(px.upstreamChoice({ CW_TEST_OPENCODE_UPSTREAM: up, CW_TEST_OPENCODE_MODEL: 'm' }).error, up).toMatch(/local server/)
    expect(px.upstreamChoice({ CW_TEST_OPENCODE_UPSTREAM: '127.0.0.1:8080' }).error).toMatch(/CW_TEST_OPENCODE_MODEL names its model/)
  })
})

describe('forwardedEffort and literal (HI-3660)', () => {
  it("forwards the effort unchanged unless the server says it takes others, and then its first, a missing one too", () => {
    expect(px.forwardedEffort('low', null)).toBe('low')
    expect(px.forwardedEffort(undefined, null)).toBe(undefined)
    expect(px.forwardedEffort('low', ['none'])).toBe('none')
    expect(px.forwardedEffort('high', ['none'])).toBe('none')
    expect(px.forwardedEffort(undefined, ['none'])).toBe('none')
    expect(px.forwardedEffort('none', ['none'])).toBe('none')
    expect(px.forwardedEffort('high', ['low', 'high'])).toBe('high')
  })
  it('names the tools a request offers, nothing else of them (HI-3661)', () => {
    expect(px.toolNames({ tools: [{ type: 'function', function: { name: 'read', description: 'x' } }, { type: 'function', function: { name: 'write' } }] })).toEqual(['read', 'write'])
    expect(px.toolNames({ tools: [] })).toBe(null)
    expect(px.toolNames({ messages: [] })).toBe(null)
    expect(px.toolNames(null)).toBe(null)
  })
  it("matches a model's name literally", () => {
    const re = new RegExp(`${px.literal('qwen3:8b')} Combwork test`)
    expect(re.test('qwen3:8b Combwork test')).toBe(true)
    expect(new RegExp(px.literal('a.b+c')).test('aXb+c')).toBe(false)
  })
})

/** A fake OpenAI-compatible server: its /v1/models, and each chat request's body as it arrived. */
async function fakeServer() {
  const got: Record<string, unknown>[] = []
  const srv = http.createServer((req, res) => {
    let b = ''
    req.on('data', (d) => (b += d))
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'gemma4-12b', reasoning: { supported_efforts: ['none'] } }, { id: 'other' }] }))
      got.push(JSON.parse(b))
      // Spaced, as Basalt writes it: the proxy's log still reads its end.
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop' }], usage: { completion_tokens: 2 } }, null, 1))
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  return { port: (srv.address() as AddressInfo).port, got, close: () => new Promise((r) => srv.close(r)) }
}
const post = (port: number, body: object) => new Promise<number>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } }, (res) => (res.resume(), res.on('end', () => resolve(res.statusCode ?? 0))))
  req.on('error', reject)
  req.end(JSON.stringify(body))
})

describe('the proxy to another local server (HI-3660)', () => {
  it("reads the server's models and its model's efforts from /v1/models", async () => {
    const up = await fakeServer()
    try {
      expect(await px.upstreamModels({ host: '127.0.0.1', port: up.port, model: 'gemma4-12b', ollama: false }, timing('hang.ui'))).toEqual({ models: ['gemma4-12b', 'other'], efforts: ['none'] })
      expect(await px.upstreamModels({ host: '127.0.0.1', port: up.port, model: 'other', ollama: false }, timing('hang.ui'))).toEqual({ models: ['gemma4-12b', 'other'], efforts: null })
    } finally {
      await up.close()
    }
  })

  it('forwards the effort the server takes, and keeps what OpenCode sent in the trace', async () => {
    const up = await fakeServer()
    const requests: Entry[] = []
    const proxy = await px.ollamaProxy({ upstream: { host: '127.0.0.1', port: up.port }, efforts: ['none'], requests, phase: () => 'prompt', extra: (j) => ({ reasoning_effort: j.reasoning_effort ?? null }) })
    try {
      expect(await post(proxy.port, { model: 'gemma4-12b', reasoning_effort: 'low', max_tokens: 100, messages: [] })).toBe(200)
      expect(await post(proxy.port, { model: 'gemma4-12b', messages: [] })).toBe(200)
      expect(up.got.map((b) => [b.reasoning_effort, b.max_tokens])).toEqual([['none', 100], ['none', px.OUTPUT_CAP]])
      expect(requests.map((r) => [r.reasoning_effort, r.effortSent, r.effortForwarded])).toEqual([['low', 'low', 'none'], [null, null, 'none']])
      expect(requests.map((r) => r.tools)).toEqual([null, null])
      expect(requests.map((r) => [r.finish, r.outTokens, r.cappedTo])).toEqual([['stop', 2, null], ['stop', 2, px.OUTPUT_CAP]])
    } finally {
      await proxy.close()
      await up.close()
    }
  })

  it("forwards Ollama's requests' effort unchanged", async () => {
    const up = await fakeServer()
    const requests: Entry[] = []
    const proxy = await px.ollamaProxy({ upstream: { host: '127.0.0.1', port: up.port }, requests, phase: () => 'prompt' })
    try {
      await post(proxy.port, { model: 'qwen3:8b', reasoning_effort: 'low', max_tokens: 100, messages: [] })
      expect(up.got[0]).toEqual({ model: 'qwen3:8b', reasoning_effort: 'low', max_tokens: 100, messages: [] })
      expect(requests[0].effortForwarded).toBe(null)
    } finally {
      await proxy.close()
      await up.close()
    }
  })
})
