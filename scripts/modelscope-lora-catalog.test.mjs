import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { clearModelScopeCatalogCache, fetchModelScopeCatalog, searchModelScopeCatalog } from '../src/modelscope-lora-catalog.ts'

const MODELSCOPE_AI = 'https://api-inference.modelscope.ai'
const MODELSCOPE_CN = 'https://api-inference.modelscope.cn'
const OPENAI = 'https://api.openai.com/v1'

function makeRawItem(id, label, stars, downloads) {
  return {
    MuseInfo: {
      model: {
        modelName: id,
        modelShowName: label,
        favoriteCount: stars,
        downloadedCount: downloads,
        stableDiffusionSubVersion: 'QWEN_IMAGE_2_1',
      },
    },
    AigcAttributes: JSON.stringify({ SubVisionFoundation: 'QWEN_IMAGE_2_1' }),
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
