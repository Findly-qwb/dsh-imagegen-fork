import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { clearModelScopeCatalogCache, fetchModelScopeCatalog, modelScopeCoverProxyUrl, resolveModelScopeCatalogTarget, searchModelScopeCatalog } from '../src/modelscope-lora-catalog.ts'

const MODELSCOPE_AI = 'https://api-inference.modelscope.ai'
const MODELSCOPE_CN = 'https://api-inference.modelscope.cn'
const OPENAI = 'https://api.openai.com/v1'

function makeRawItem(id, label, stars, downloads, cover = 'DEFAULT', triggerWords = ['trigger']) {
  const coverUrl = cover === 'DEFAULT' ? `https://resources.modelscope.cn/cover-images/${encodeURIComponent(id)}.png` : cover
  return {
    MuseInfo: {
      model: {
        modelName: id,
        modelShowName: label,
        favoriteCount: stars,
        downloadedCount: downloads,
        stableDiffusionSubVersion: 'QWEN_IMAGE_2_1',
      },
      versions: [{ coverImages: coverUrl === undefined ? [] : [{ url: coverUrl, csiJobStatus: 'APPROVED' }] }],
    },
    AigcAttributes: JSON.stringify({ SubVisionFoundation: 'QWEN_IMAGE_2_1' }),
    TriggerWords: triggerWords,
  }
}

/** Build `pages` pages of `perPage` rows with globally descending stars. */
function makeCatalogPages(pages, perPage, duplicates) {
  const result = {}
  const ids = new Set()
  let idCounter = 1
  const total = pages * perPage
  for (let page = 1; page <= pages; page += 1) {
    const items = []
    for (let index = 0; index < perPage; index += 1) {
      const uniqueId = `owner${page}/repo${idCounter}`
      const stars = total - ((page - 1) * perPage + index)
      const downloads = 1000 - ((page - 1) * perPage + index)
      items.push(makeRawItem(uniqueId, `LoRA ${uniqueId}`, stars, downloads))
      ids.add(uniqueId)
      idCounter += 1
    }
    if (duplicates && page === 2) {
      // Same id as page 1: dedup must keep the first occurrence.
      const firstId = ids.values().next().value
      items.push(makeRawItem(firstId, 'Duplicate label', 9999, 9999))
    }
    result[page] = items
  }
  return { pages: result, totalCount: total }
}

function createFetchMock(catalog, callLog) {
  return async (url, init) => {
    if (!String(url).includes('dolphin/models')) {
      return new Response(JSON.stringify({ Data: { Model: { Models: [], TotalCount: 0 } } }), { status: 200 })
    }
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
    const page = Number(body.PageNumber)
    callLog.push({ url: String(url), page, name: body.Name, criterion: body.Criterion })
    const items = catalog.pages[page] ?? []
    return new Response(JSON.stringify({ Data: { Model: { Models: items, TotalCount: catalog.totalCount } } }), { status: 200 })
  }
}

beforeEach(() => {
  clearModelScopeCatalogCache()
})

test('fetchModelScopeCatalog reads only the first pages, dedupes and sorts by popularity', async () => {
  const callLog = []
  const catalog = makeCatalogPages(5, 50, true)
  const originalFetch = globalThis.fetch
  globalThis.fetch = createFetchMock(catalog, callLog)
  try {
    const result = await fetchModelScopeCatalog(MODELSCOPE_AI, 'qwen21')
    // Bounded load: 2 pages x 50 rows, never the full 250-row directory.
    assert.equal(callLog.length, 2)
    assert.deepEqual(callLog.map(entry => entry.page), [1, 2])
    assert.equal(result.length, 100)
    assert.equal(result.every(item => item.base === 'qwen21'), true)
    assert.equal(result.every(item => item.site === 'ai'), true)
    // The duplicate row keeps the first occurrence, not the later 9999-star copy.
    const duplicate = result.find(item => item.id === 'owner1/repo1')
    assert.equal(duplicate?.label, 'LoRA owner1/repo1')
    assert.ok(result.every((item, index) => index === 0 || item.stars <= result[index - 1].stars))
    assert.equal(result[0].stars, 250)
    // The request must carry the base-model filter, not a free-text name.
    assert.equal(callLog[0].criterion[0].values[0], 'QWEN_IMAGE_2_1')
    assert.equal(callLog[0].name, '')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchModelScopeCatalog hits the site-specific host and ignores non-ModelScope URLs', async () => {
  const callLog = []
  const catalog = makeCatalogPages(2, 50, false)
  const originalFetch = globalThis.fetch
  globalThis.fetch = createFetchMock(catalog, callLog)
  try {
    const aiResult = await fetchModelScopeCatalog(MODELSCOPE_AI, 'qwen21')
    assert.equal(aiResult.length, 100)
    assert.equal(aiResult[0].site, 'ai')
    assert.equal(callLog[0].url.includes('modelscope.ai'), true)

    clearModelScopeCatalogCache()
    callLog.length = 0
    const cnResult = await fetchModelScopeCatalog(MODELSCOPE_CN, 'qwen21')
    assert.equal(cnResult.length, 100)
    assert.equal(cnResult[0].site, 'cn')
    assert.equal(callLog[0].url.includes('www.modelscope.cn'), true)

    const callsBefore = callLog.length
    const noModelscopeResult = await fetchModelScopeCatalog(OPENAI, 'qwen21')
    assert.deepEqual(noModelscopeResult, [])
    // A non-ModelScope channel must not trigger any directory request.
    assert.equal(callLog.length, callsBefore)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchModelScopeCatalog caches results so repeated calls do not refetch', async () => {
  const callLog = []
  const catalog = makeCatalogPages(2, 50, false)
  const originalFetch = globalThis.fetch
  globalThis.fetch = createFetchMock(catalog, callLog)
  try {
    const first = await fetchModelScopeCatalog(MODELSCOPE_AI, 'qwen21')
    const callsAfterFirst = callLog.length
    const second = await fetchModelScopeCatalog(MODELSCOPE_AI, 'qwen21')
    assert.equal(callLog.length, callsAfterFirst)
    assert.deepEqual(second, first)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('searchModelScopeCatalog sends the platform Name filter for one page', async () => {
  const callLog = []
  const catalog = makeCatalogPages(2, 30, false)
  const originalFetch = globalThis.fetch
  globalThis.fetch = createFetchMock(catalog, callLog)
  try {
    const result = await searchModelScopeCatalog(MODELSCOPE_AI, 'qwen21', ' 3D ')
    assert.equal(callLog.length, 1)
    assert.equal(callLog[0].page, 1)
    assert.equal(callLog[0].name, '3D')
    assert.equal(result.length, 30)
    assert.deepEqual(await searchModelScopeCatalog(MODELSCOPE_AI, 'qwen21', '   '), [])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('gallery rows expose coverUrl and triggerWords and exclude coverless or moderated rows', async () => {
  const catalog = {
    pages: {
      1: [
        makeRawItem('owner/good', 'Good', 10, 100, 'https://resources.modelscope.ai/cover-images/good.png', ['cat', 'orange']),
        makeRawItem('owner/nocover', 'No cover', 9, 90, null),
        makeRawItem('owner/auditing', 'Auditing', 8, 80, 'https://resources.modelscope.ai/cover-images/auditing.png', []),
        makeRawItem('owner/video', 'Video', 7, 70, 'https://resources.modelscope.ai/cover-images/demo.mp4', []),
      ],
    },
    totalCount: 4,
  }
  catalog.pages[1][2].MuseInfo.versions[0].coverImages[0].csiJobStatus = 'AUDITING'
  const originalFetch = globalThis.fetch
  globalThis.fetch = createFetchMock(catalog, [])
  try {
    const items = await fetchModelScopeCatalog(MODELSCOPE_AI, 'qwen21')
    assert.equal(items.length, 1)
    assert.equal(items[0].id, 'owner/good')
    assert.equal(items[0].coverUrl, 'https://resources.modelscope.ai/cover-images/good.png')
    assert.deepEqual(items[0].triggerWords, ['cat', 'orange'])
    assert.equal(modelScopeCoverProxyUrl(items[0].coverUrl), `/api/dsh-imagegen/lora/cover?url=${encodeURIComponent(items[0].coverUrl)}`)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('MOSS-Image models resolve to the MOSS_IMAGE_SFT directory on both sites', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return Response.json({ Data: { Model: { Models: [makeRawItem('owner/moss-lora', 'MOSS LoRA', 1, 10, 'https://resources.modelscope.ai/cover-images/moss.png', [])], TotalCount: 1 } } })
  }
  try {
    clearModelScopeCatalogCache()
    const ai = await fetchModelScopeCatalog('https://api-inference.modelscope.ai', 'moss')
    assert.equal(ai.length, 1)
    assert.equal(calls[0].url, 'https://www.modelscope.ai/api/v1/dolphin/models')
    assert.equal(calls[0].body.Criterion[0].values[0], 'MOSS_IMAGE_SFT')
    clearModelScopeCatalogCache()
    const cn = await fetchModelScopeCatalog('https://api-inference.modelscope.cn/', 'moss')
    assert.equal(cn.length, 1)
    // Each catalog call fetches DEFAULT_PAGES pages, so the cn call starts at calls[2].
    const cnCalls = calls.filter(call => call.url.includes('www.modelscope.cn'))
    assert.equal(cnCalls.length, 2)
    assert.ok(cnCalls.every(call => call.body.Criterion[0].values[0] === 'MOSS_IMAGE_SFT'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('dynamic base resolution falls back to SubVisionFoundation metadata for unknown models', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    calls.push(u)
    if (u.includes('/api/v1/models/')) {
      return Response.json({ Data: { AigcType: 'Checkpoint', SubVisionFoundation: 'SD_XL' } })
    }
    const body = JSON.parse(init.body)
    return Response.json({ Data: { Model: { Models: [makeRawItem('owner/sdxl-lora', 'SDXL LoRA', 1, 10, 'https://resources.modelscope.ai/cover-images/sdxl.png', [])], TotalCount: 1 } } })
  }
  try {
    clearModelScopeCatalogCache()
    const target = await resolveModelScopeCatalogTarget('https://api-inference.modelscope.ai', 'HingXuan/WAI-illustrious-SDXL-v17')
    assert.deepEqual(target, { filter: 'SD_XL' })
    const items = await fetchModelScopeCatalog('https://api-inference.modelscope.ai', target)
    assert.equal(items.length, 1)
    assert.equal(items[0].id, 'owner/sdxl-lora')
    // metadata lookup happened first, then the directory query with the SD_XL filter
    assert.match(calls[0], /\/api\/v1\/models\/HingXuan\/WAI-illustrious-SDXL-v17$/)
    const query = calls.find(c => c.includes('dolphin/models'))
    assert.ok(query !== undefined)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('dynamic base resolution prefers curated families without metadata lookups', async () => {
  const originalFetch = globalThis.fetch
  let metadataCalls = 0
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/v1/models/')) metadataCalls++
    return Response.json({ Data: {} })
  }
  try {
    clearModelScopeCatalogCache()
    assert.equal(await resolveModelScopeCatalogTarget('https://api-inference.modelscope.cn', 'krea/Krea-2-Turbo'), 'krea2')
    assert.equal(await resolveModelScopeCatalogTarget('https://api-inference.modelscope.cn', 'openmoss/MOSS-Image-SFT'), 'moss')
    assert.equal(metadataCalls, 0)
    // unknown metadata -> undefined
    assert.equal(await resolveModelScopeCatalogTarget('https://api-inference.modelscope.cn', 'someone/no-such-model'), undefined)
    assert.equal(metadataCalls, 2)
    // non-ModelScope channel must never query metadata
    assert.equal(await resolveModelScopeCatalogTarget('https://api.openai.com/v1', 'someone/no-such-model'), undefined)
    assert.equal(metadataCalls, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})
