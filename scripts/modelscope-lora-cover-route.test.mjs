/**
 * HTTP contract for the ModelScope LoRA cover proxy route against the built
 * plugin bundle: URL allow-list, width clamping, OSS resize param and
 * redirect rejection. DSH_HOME points the cover cache at a temp directory.
 */
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test, { after } from 'node:test'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-lora-cover-route-'))
process.env.DSH_HOME = root
const { makeRoutes } = await import('../lib/index.js')

after(async () => { await fs.rm(root, { recursive: true, force: true }) })

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
/** Unique cover URL per case so the shared disk cache never leaks across tests. */
let coverSeq = 0
function coverUrl(query = '') {
  coverSeq += 1
  return `https://resources.modelscope.cn/cover-images/route-${coverSeq}.png${query}`
}

function makeRequest(url, method = 'GET') {
  return Object.assign(Readable.from([]), {
    headers: { host: 'localhost:3000' },
    socket: { remoteAddress: '127.0.0.1' },
    method,
    url,
  })
}

async function invoke(route, url, method = 'GET') {
  let status
  let headers = {}
  let content
  await route.handler(makeRequest(url, method), {
    writeHead(value, valueHeaders) { status = value; headers = valueHeaders ?? {} },
    end(value) { content = value },
  })
  return { status, headers, content }
}

function routesForCover() {
  const routes = makeRoutes({ settings: { describe: () => [], mutate: async () => {} }, resolve: () => ({ apiUrl: '', apiKey: '' }) })
  const route = routes.find(candidate => candidate.path.endsWith('/lora/cover'))
  assert.ok(route)
  return route
}

test('cover proxy validates the target URL and method', async () => {
  const route = routesForCover()
  const post = await invoke(route, route.path, 'POST')
  assert.equal(post.status, 405)

  const badHost = await invoke(route, `${route.path}?url=${encodeURIComponent('https://evil.example.com/cover-images/a.png')}`)
  assert.equal(badHost.status, 400)

  const badPath = await invoke(route, `${route.path}?url=${encodeURIComponent('https://resources.modelscope.cn/other/a.png')}`)
  assert.equal(badPath.status, 400)

  const notAUrl = await invoke(route, `${route.path}?url=not-a-url`)
  assert.equal(notAUrl.status, 400)
})

test('cover proxy requests the OSS resize variant and clamps width', async () => {
  const route = routesForCover()
  const seen = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    seen.push(String(url))
    return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
  }
  try {
    const plain = coverUrl()
    const defaultWidth = await invoke(route, `${route.path}?url=${encodeURIComponent(plain)}`)
    assert.equal(defaultWidth.status, 200)
    assert.equal(defaultWidth.headers['content-type'], 'image/png')
    assert.equal(seen[0], `${plain}?x-oss-process=image%2Fresize%2Cw_360`)

    const explicitCover = coverUrl()
    const explicit = await invoke(route, `${route.path}?url=${encodeURIComponent(explicitCover)}&w=400`)
    assert.equal(explicit.status, 200)
    assert.equal(seen.at(-1), `${explicitCover}?x-oss-process=image%2Fresize%2Cw_400`)

    // Out-of-range / non-numeric widths fall back to the default instead of
    // being pasted into the OSS process expression. Each case uses a fresh
    // URL so the cache never short-circuits the upstream request.
    for (const bogus of ['0', '-5', '99999', 'abc']) {
      const candidate = coverUrl()
      const response = await invoke(route, `${route.path}?url=${encodeURIComponent(candidate)}&w=${encodeURIComponent(bogus)}`)
      assert.equal(response.status, 200)
      assert.equal(seen.at(-1), `${candidate}?x-oss-process=image%2Fresize%2Cw_360`)
    }

    // Existing query parameters on the upstream URL must be preserved, not
    // duplicated into a second `?`.
    const withQuery = coverUrl('?version=1')
    const queried = await invoke(route, `${route.path}?url=${encodeURIComponent(withQuery)}`)
    assert.equal(queried.status, 200)
    const requested = new URL(seen.at(-1))
    assert.equal(requested.searchParams.get('version'), '1')
    assert.equal(requested.searchParams.get('x-oss-process'), 'image/resize,w_360')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('cover proxy rejects redirects to non-ModelScope hosts and serves cached bytes', async () => {
  const route = routesForCover()
  const originalFetch = globalThis.fetch
  try {
    const redirectCover = coverUrl()
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example.com/x.png' } })
    const rejected = await invoke(route, `${route.path}?url=${encodeURIComponent(redirectCover)}`)
    assert.equal(rejected.status, 502)

    const cacheCover = coverUrl()
    let calls = 0
    globalThis.fetch = async () => {
      calls += 1
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } })
    }
    const first = await invoke(route, `${route.path}?url=${encodeURIComponent(cacheCover)}`)
    assert.equal(first.status, 200)
    assert.equal(calls, 1)
    // Second request is served from cache: no upstream call, same bytes.
    const second = await invoke(route, `${route.path}?url=${encodeURIComponent(cacheCover)}`)
    assert.equal(second.status, 200)
    assert.equal(calls, 1)
    assert.deepEqual(second.content, first.content)
  } finally {
    globalThis.fetch = originalFetch
  }
})
