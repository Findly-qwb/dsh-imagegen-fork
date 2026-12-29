/**
 * Prompt-template library store (multi-source).
 *
 * The library is a registry of independent sources (see TEMPLATE_SOURCES in
 * protocol.ts): each source has its own upstream JSON list, its own bundled
 * snapshot, its own refreshed runtime copy, and its own on-disk image pool.
 * Sources never mix — the overlay shows one tab per source and every request
 * names the source explicitly.
 *
 * Each case list ships as a bundled snapshot (src/templates/<file>, inside the
 * npm package) so every library works offline out of the box; a successful
 * refresh (manual, or the periodic background sync) writes a runtime copy
 * under ~/.dsh/dsh-imagegen/templates/<sourceId>/ which then takes precedence.
 * Reference images are not bundled (hundreds of files, ≈100 MB per source) —
 * they are fetched from the source's mirror on demand, cached on disk under
 * ~/.dsh/dsh-imagegen/template-images/<sourceId>/, and served from there on
 * every later view.
 *
 * Framework-free (node:fs only) so the route layer and tests can drive it
 * directly.
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CIVITAI_PROMPTLESS_PREFIX, DEFAULT_CIVITAI_PERIOD, DEFAULT_TEMPLATE_SOURCE_ID, TEMPLATE_SOURCES, isCivitaiPeriod, isPromptlessTemplate, isTemplateSourceId, type CivitaiPeriod, type TemplateCase, type TemplateListResult, type TemplateRefreshResult, type TemplateSample } from './protocol.ts'

/** Host-side fetch definition of one source (ids mirror TEMPLATE_SOURCES). */
interface TemplateSourceDef {
  /** Upstream JSON list refreshed from. */
  listUrl?: string
  /** Remote image directory (file names come from the case list). */
  imageBaseUrl?: string
  /** Bundled snapshot shipped inside the package. */
  bundledPath: string
  /** False when the snapshot only changes with a plugin release. */
  refreshable?: boolean
  /** Hosts allowed for absolute image URLs from this source. */
  allowedImageHosts?: readonly string[]
  /** Optional source-specific URL variants / mirrors for one image reference. */
  imageUrls?: (ref: string) => string[]
  /**
   * Pre-1.6 single-source layout: refreshed copies and images lived in
   * unscoped paths. Read as a fallback so existing users keep their state
   * until the next refresh rewrites it into the scoped location.
   */
  legacySnapshotPath?: string
  legacyImageDir?: string
}

/** Source registry (host half): where each TEMPLATE_SOURCES entry loads from. */
const SOURCE_DEFS: Record<string, TemplateSourceDef> = {
  vibeui: {
    listUrl: 'https://vibeui.top/extra/awesome-gpt-image-2/data/cases.json',
    imageBaseUrl: 'https://vibeui.top/extra/awesome-gpt-image-2/data/images/',
    bundledPath: fileURLToPath(new URL('../src/templates/cases.json', import.meta.url)),
    legacySnapshotPath: 'legacy',
    legacyImageDir: 'legacy',
  },
  canghe: {
    listUrl: 'https://gpt-image2.canghe.ai/cases.json',
    imageBaseUrl: 'https://gpt-image2.canghe.ai/images/',
    bundledPath: fileURLToPath(new URL('../src/templates/canghe-cases.json', import.meta.url)),
  },
  handraw: {
    bundledPath: fileURLToPath(new URL('../src/templates/handraw-cases.json', import.meta.url)),
    refreshable: false,
    allowedImageHosts: ['cdn.jsdelivr.net', 'raw.githubusercontent.com'],
    imageUrls: (ref) => {
      const match = /^https:\/\/cdn\.jsdelivr\.net\/gh\/yang0\/handraw-style@([^/]+)(\/.*)$/i.exec(ref)
      return match?.[1] !== undefined && match[2] !== undefined
        ? [ref, `https://raw.githubusercontent.com/yang0/handraw-style/${match[1]}${match[2]}`]
        : [ref]
    },
  },
  'prompt-signal': {
    bundledPath: fileURLToPath(new URL('../src/templates/prompt-signal-cases.json', import.meta.url)),
    refreshable: false,
    allowedImageHosts: ['raw.githubusercontent.com', 'pbs.twimg.com', 'mosaic.fxtwitter.com'],
  },
  evolink: {
    bundledPath: fileURLToPath(new URL('../src/templates/evolink-cases.json', import.meta.url)),
    refreshable: false,
    allowedImageHosts: ['raw.githubusercontent.com'],
  },
  civitai: {
    // No bundled snapshot: the feed is dynamic and only pulled on demand.
    bundledPath: fileURLToPath(new URL('../src/templates/civitai-cases.json', import.meta.url)),
    refreshable: true,
    allowedImageHosts: ['image.civitai.com'],
  },
}

/** Category label map mirrored from the upstream sites' site.js (zh names). */
const CATEGORY_ZH: Record<string, string> = {
  'Architecture & Spaces': '建筑与空间',
  'Brand & Logos': '品牌与标志',
  'Characters & People': '人物与角色',
  'Charts & Infographics': '图表与信息可视化',
  'Documents & Publishing': '文档与出版物',
  'History & Classical Themes': '历史与古风题材',
  'Illustration & Art': '插画与艺术',
  'Other Use Cases': '其他应用场景',
  'Photography & Realism': '摄影与写实',
  'Posters & Typography': '海报与排版',
  'Products & E-commerce': '商品与电商',
  'Scenes & Storytelling': '场景与叙事',
  'UI & Interfaces': 'UI 与界面',
  'Portraits & Fashion': '人像与时尚',
  'Celebrities & Sports': '名人与运动',
  'Characters & IP': '角色与 IP',
  'Food & Beverage': '美食与饮品',
  'Brand & Icons': '品牌与图标',
  'Social Media & Stickers': '社媒与表情包',
  'Infographics & Diagrams': '信息图与图解',
  'UI & App Screens': 'UI 与应用界面',
  'Architecture & Interiors': '建筑与室内',
  'Cinematic & Storytelling': '影视与叙事',
  'Illustration & Comics': '插画与漫画',
  'Historical & Fantasy': '历史与幻想',
  'Animals & Nature': '动物与自然',
  'Other Creative Uses': '其他创意用途',
}

const DATA_DIR = path.join(homedir(), '.dsh', 'dsh-imagegen')
const REFRESHED_DIR = path.join(DATA_DIR, 'templates')
const IMAGE_CACHE_ROOT = path.join(DATA_DIR, 'template-images')
/** Browser-generated small thumbnails for template cards (per source). */
const THUMB_CACHE_ROOT = path.join(DATA_DIR, 'template-thumbs')
/** Pre-1.6 single-source locations (vibeui fallbacks). */
const LEGACY_SNAPSHOT_PATH = path.join(REFRESHED_DIR, 'cases.json')
const LEGACY_IMAGE_DIR = IMAGE_CACHE_ROOT

/** Budget for one upstream fetch (list refresh or one image). */
const FETCH_TIMEOUT_MS = 60_000

/** Refuse to cache implausibly large "images". */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

/* ------------------------------ Civitai (civitai.red) --------------------- */

/** Public images feed of the mature-enabled Civitai front door. */
const CIVITAI_API = 'https://civitai.red/api/v1/images'
/** User-facing page of one image. */
const CIVITAI_IMAGE_PAGE = 'https://civitai.red/images/'
/** One page of the feed; the API maximum is 200, 100 keeps one click quick. */
const CIVITAI_PAGE_LIMIT = 100
/** All maturity levels at once: None | Soft | Mature | X. */
const CIVITAI_BROWSING_LEVEL = 31
/** The only sort this source pulls (matches the Civitai "Most Reactions" menu). */
const CIVITAI_SORT = 'Most Reactions'
/**
 * Default time window for the Civitai feed: the website's `imageFilterSchema`
 * defaults to `period: Week` with `sort: MostReactions`. The API defaults to
 * `AllTime` when `period` is omitted, so the value is always sent explicitly.
 */
const CIVITAI_PERIOD: CivitaiPeriod = DEFAULT_CIVITAI_PERIOD
/** Request budget for one feed page. */
const CIVITAI_PAGE_TIMEOUT_MS = 45_000
/** Retry budget for a transient overloaded response (503 / 429). */
const CIVITAI_RETRY_ATTEMPTS = 3
/** Content-level label map; the category IS the Civitai maturity level. */
const CIVITAI_LEVEL_ZH: Record<string, string> = {
  None: '全年龄',
  Soft: '轻度',
  Mature: '成熟',
  X: '成人',
}
/** Only plain images are mirrored; videos and audio carry no prompt metadata. */
const CIVITAI_MEDIA_TYPE = 'image'

/** One persisted Civitai feed state, kept beside the generated case list. */
interface CivitaiFeedState {
  /** Opaque cursor returned by the last successful page (absent at the end). */
  cursor?: string
  /** Time window the cursor belongs to; changing it restarts the feed. */
  period?: CivitaiPeriod
  /**
   * True when the stored list was pulled with prompt-less images kept. Older
   * caches (before that change) lack the flag, so their cursor belongs to a
   * list that dropped those entries: they restart once to mirror the feed.
   */
  promptless?: boolean
  /** When the last page was pulled. */
  updatedAt?: string
  /** Whether the feed reported no further pages. */
  exhausted?: boolean
}

/** Normalize one raw Civitai image into the library's wire case. */
function civitaiCaseOf(raw: unknown): TemplateCase | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  if (record.type !== CIVITAI_MEDIA_TYPE) return undefined
  const id = typeof record.id === 'number' && Number.isFinite(record.id)
    ? String(record.id)
    : typeof record.id === 'string' ? record.id.trim() : ''
  if (id === '') return undefined
  const meta = record.meta !== null && typeof record.meta === 'object' ? record.meta as Record<string, unknown> : undefined
  const prompt = typeof meta?.prompt === 'string' ? meta.prompt.trim() : ''
  // An image without generation metadata still belongs to the feed (it is
  // shown on the site); it becomes a read-only case the client filters out
  // unless the user opts in to prompt-less entries.
  const promptless = prompt === ''
  const rawUrl = typeof record.url === 'string' ? record.url.trim() : ''
  let image = ''
  try {
    const parsed = new URL(rawUrl)
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.toLowerCase() === 'image.civitai.com') {
      // Cards and details are small: the CDN serves a width-bounded JPEG for
      // the same object, while the full original stays in the prompt links.
      const thumb = new URL(parsed.toString().replace('/original=true/', '/width=450/'))
      image = thumb.toString()
    }
  } catch { /* unusable URL → empty image */ }
  if (image === '') return undefined
  const level = typeof record.nsfwLevel === 'string' && record.nsfwLevel !== '' ? record.nsfwLevel : 'None'
  const categoryZh = CIVITAI_LEVEL_ZH[level] ?? level
  const username = typeof record.username === 'string' ? record.username.trim() : ''
  const baseModel = typeof record.baseModel === 'string' ? record.baseModel.trim() : ''
  const tags = Array.isArray(record.tags)
    ? record.tags
      .map(tag => (tag !== null && typeof tag === 'object' ? (tag as { name?: unknown }).name : undefined))
      .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
      .map(name => name.trim())
    : []
  let title: string
  if (promptless) {
    // No prompt to title the card with: lead with the model/tool that made it
    // and the first few tags, which is how the site labels these images.
    const head = baseModel !== '' ? baseModel : (username !== '' ? `@${username}` : 'Civitai')
    const detail = tags.length > 0 ? ` · ${tags.slice(0, 4).join(', ')}` : (username !== '' && baseModel !== '' ? ` · @${username}` : '')
    const rawTitle = `${head}${detail}`
    title = rawTitle.length > 40 ? `${rawTitle.slice(0, 40)}…` : rawTitle
  } else {
    const titleSource = prompt.replace(/\s+/g, ' ').trim()
    title = titleSource.length > 40 ? `${titleSource.slice(0, 40)}…` : titleSource
  }
  const styles = baseModel !== '' ? [baseModel, ...tags] : tags
  return {
    id,
    title,
    prompt: promptless ? `${CIVITAI_PROMPTLESS_PREFIX}${id}` : prompt,
    category: level,
    categoryZh,
    styles,
    scenes: [],
    sourceLabel: username === '' ? '' : `@${username}`,
    sourceUrl: `${CIVITAI_IMAGE_PAGE}${encodeURIComponent(id)}`,
    githubUrl: '',
    image,
    featured: false,
  }
}

/** True when a stored case is a Civitai image without prompt metadata. */
function isPromptlessCase(item: Pick<TemplateCase, 'prompt'>): boolean {
  return isPromptlessTemplate(item)
}

/** Read the persisted Civitai cursor state; undefined when absent/corrupt. */
async function readCivitaiState(sourceId: string): Promise<CivitaiFeedState | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(REFRESHED_DIR, sourceId, 'state.json'), 'utf8')) as unknown
    if (raw === null || typeof raw !== 'object') return undefined
    const record = raw as Record<string, unknown>
    return {
      ...typeof record.cursor === 'string' && record.cursor !== '' ? { cursor: record.cursor } : {},
      ...isCivitaiPeriod(record.period) ? { period: record.period } : {},
      ...record.promptless === true ? { promptless: true } : {},
      ...typeof record.updatedAt === 'string' && record.updatedAt !== '' ? { updatedAt: record.updatedAt } : {},
      ...record.exhausted === true ? { exhausted: true } : {},
    }
  } catch {
    return undefined
  }
}

/** Atomically write one small JSON state file beside the source's cases. */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  await fs.writeFile(tmp, JSON.stringify(value), 'utf8')
  await fs.rename(tmp, file)
}

/** Request one Civitai feed page; retries a transient overload response. */
async function fetchCivitaiPage(params: URLSearchParams, apiKey: string): Promise<{ items: unknown[]; nextCursor: string }> {
  const url = `${CIVITAI_API}?${params.toString()}`
  let lastError: Error | undefined
  for (let attempt = 1; attempt <= CIVITAI_RETRY_ATTEMPTS; attempt += 1) {
    let response: Response
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(CIVITAI_PAGE_TIMEOUT_MS),
        headers: apiKey === '' ? undefined : { authorization: `Bearer ${apiKey}` },
      })
    } catch (error) {
      lastError = new Error(`无法连接 Civitai（civitai.red）：${error instanceof Error ? error.message : String(error)}`)
      if (attempt < CIVITAI_RETRY_ATTEMPTS) continue
      throw lastError
    }
    if (response.status === 401) throw new Error('Civitai API Key 无效或已失效：请到「设置 → 生图配置 → 提示词模板库」更新')
    if (response.status === 429 || response.status === 503) {
      lastError = new Error(`Civitai 暂时限流或过载（HTTP ${response.status}），请稍后重试`)
      if (attempt < CIVITAI_RETRY_ATTEMPTS) {
        const retryAfter = Number(response.headers.get('retry-after') ?? 2)
        await new Promise(resolve => setTimeout(resolve, Math.min(10_000, Math.max(500, Number.isFinite(retryAfter) ? retryAfter * 1000 : 2000))))
        continue
      }
      throw lastError
    }
    if (!response.ok) throw new Error(`Civitai 返回 HTTP ${response.status}`)
    let payload: unknown
    try { payload = await response.json() } catch { throw new Error('Civitai 返回了非 JSON 响应') }
    if (payload === null || typeof payload !== 'object') throw new Error('Civitai 返回数据格式无效')
    const record = payload as Record<string, unknown>
    const items = Array.isArray(record.items) ? record.items : []
    const metadata = record.metadata !== null && typeof record.metadata === 'object' ? record.metadata as Record<string, unknown> : undefined
    const nextCursor = typeof metadata?.nextCursor === 'string' ? metadata.nextCursor : ''
    return { items, nextCursor }
  }
  throw lastError ?? new Error('Civitai 请求失败')
}

/**
 * Pull the next page of the Civitai feed and merge it into the source's
 * runtime list. The first call starts at the top of the feed; later calls
 * continue from the persisted cursor so repeated clicks walk further back.
 * The API Key is optional (anonymous calls already return every maturity
 * level); it only lets authenticated callers see their account's ceiling.
 */
export async function refreshCivitaiSource(options: { apiKey?: string; period?: CivitaiPeriod } = {}): Promise<{ total: number; added: number; fetchedAt: string; cursor?: string; exhausted?: boolean; period: CivitaiPeriod; promptless: number }> {
  const sourceId = 'civitai'
  const apiKey = (options.apiKey ?? '').trim()
  const period: CivitaiPeriod = isCivitaiPeriod(options.period) ? options.period : CIVITAI_PERIOD
  const previousState = await readCivitaiState(sourceId)
  const cached = (await listTemplates(sourceId)).cases
  // A cursor belongs to the filters it was issued for: when the time window
  // changed (e.g. an older cache used AllTime), start the feed over so the
  // library mirrors what the site shows now instead of mixing windows. The
  // same applies to caches from before prompt-less images were kept.
  const samePeriod = previousState?.period === period && previousState?.promptless === true
  const existing = samePeriod ? cached : []
  // The feed is already exhausted: keep the merged list and say so instead
  // of restarting from the first page and re-walking old entries.
  if (samePeriod && previousState?.exhausted === true && existing.length > 0) {
    return { total: existing.length, added: 0, fetchedAt: previousState.updatedAt ?? new Date().toISOString(), exhausted: true, period, promptless: existing.filter(item => isPromptlessCase(item)).length }
  }
  const params = new URLSearchParams({
    limit: String(CIVITAI_PAGE_LIMIT),
    sort: CIVITAI_SORT,
    period,
    type: CIVITAI_MEDIA_TYPE,
    withMeta: 'true',
    withTags: 'true',
    browsingLevel: String(CIVITAI_BROWSING_LEVEL),
  })
  let cursor = samePeriod ? previousState?.cursor ?? '' : ''
  let page: { items: unknown[]; nextCursor: string }
  try {
    if (cursor !== '') params.set('cursor', cursor)
    page = await fetchCivitaiPage(params, apiKey)
  } catch (error) {
    // A stale cursor is rejected with 400: restart from the first page once.
    if (cursor !== '' && /HTTP 400/.test(error instanceof Error ? error.message : '')) {
      params.delete('cursor')
      page = await fetchCivitaiPage(params, apiKey)
    } else {
      throw error
    }
  }
  const seen = new Set(existing.map(item => item.id))
  const fresh: TemplateCase[] = []
  for (const raw of page.items) {
    const item = civitaiCaseOf(raw)
    if (item === undefined || seen.has(item.id)) continue
    seen.add(item.id)
    fresh.push(item)
  }
  const cases = [...existing, ...fresh]
  const fetchedAt = new Date().toISOString()
  const snapshot = {
    repository: 'https://civitai.red/',
    sourceUrl: CIVITAI_API,
    fetchedAt,
    totalCases: cases.length,
    cases,
  }
  await writeJsonAtomic(path.join(REFRESHED_DIR, sourceId, 'cases.json'), snapshot)
  const nextState: CivitaiFeedState = {
    ...page.nextCursor === '' ? { exhausted: true } : { cursor: page.nextCursor },
    period,
    promptless: true,
    updatedAt: fetchedAt,
  }
  await writeJsonAtomic(path.join(REFRESHED_DIR, sourceId, 'state.json'), nextState)
  const result: TemplateListResult = { sourceId, cases, total: cases.length, origin: 'refreshed', repository: snapshot.repository, fetchedAt, period }
  memos.set(sourceId, result)
  return {
    total: cases.length,
    added: fresh.length,
    fetchedAt,
    period,
    promptless: cases.filter(item => isPromptlessCase(item)).length,
    ...nextState.cursor === undefined ? {} : { cursor: nextState.cursor },
    ...nextState.exhausted === true ? { exhausted: true } : {},
  }
}

/** Strict legacy reference-image file names this store writes and serves. */
const IMAGE_FILE_PATTERN = /^case\d+\.(jpg|jpeg|png|webp|gif)$/i

/** Cache file names this store writes: legacy bare names or hashed URLs. */
const CACHE_FILE_PATTERN = /^(?:case\d+\.(?:jpg|jpeg|png|webp|gif)|[0-9a-f]{32}(?:\.[a-z0-9]{2,5})?)$/i

/** Total disk budget for mirrored reference images across every source. */
const IMAGE_CACHE_BUDGET_BYTES = 256 * 1024 * 1024

/** Absolute image URL length accepted from bundled/refreshed snapshots. */
const MAX_IMAGE_URL_LENGTH = 4_000

/** The on-disk / wire shape of the case-list snapshot. */
interface CasesSnapshot {
  repository?: unknown
  fetchedAt?: unknown
  cases?: unknown
}

/** Per-source in-memory memo of the active list (avoid re-parsing per request). */
const memos = new Map<string, TemplateListResult>()

/** Per-file in-flight downloads, so a gallery scroll never double-fetches. */
const inflightImages = new Map<string, Promise<{ data: Buffer; mime: string } | undefined>>()

/** Valid image references of one active case list (built once per list). */
const imageRefSets = new WeakMap<readonly TemplateCase[], Set<string>>()

/** One cached reference-image file: where it lives, its size, last use (ms). */
interface TemplateImageCacheEntry {
  sourceId: string
  file: string
  size: number
  at: number
}

/** In-memory mirror of the disk cache, loaded lazily on the first write. */
const imageCacheEntries = new Map<string, TemplateImageCacheEntry>()
let imageCacheBytes = 0
let imageCacheBudgetBytes = IMAGE_CACHE_BUDGET_BYTES
let imageCacheLoaded: Promise<void> | undefined
let imageCacheWrites: Promise<void> = Promise.resolve()

/** Stable key of one cached reference image. */
function imageCacheKey(sourceId: string, file: string): string {
  return `${sourceId}/${file}`
}

/** Valid image references of a memoized case list (WeakMap keeps one Set per list). */
function imageRefsOf(list: TemplateListResult): Set<string> {
  let refs = imageRefSets.get(list.cases)
  if (refs === undefined) {
    refs = new Set(list.cases.map(entry => entry.image))
    imageRefSets.set(list.cases, refs)
  }
  return refs
}

/**
 * Build the in-memory index of already-cached files from disk: every
 * source-scoped file that matches the cache naming scheme, with its size and
 * mtime (used as the initial last-use time after a restart). A cache inherited
 * from an older build can exceed the budget: trim it right after indexing,
 * sparing `keepKey` (the file that triggered the load).
 */
function loadImageCacheIndex(keepKey?: string): Promise<void> {
  if (imageCacheLoaded !== undefined) return imageCacheLoaded
  imageCacheLoaded = (async () => {
    let sources: string[] = []
    try {
      const entries = await fs.readdir(IMAGE_CACHE_ROOT, { withFileTypes: true })
      sources = entries.filter(entry => entry.isDirectory() && sourceDefOf(entry.name) !== undefined).map(entry => entry.name)
    } catch {
      return
    }
    for (const sourceId of sources) {
      let files: string[] = []
      try {
        files = await fs.readdir(path.join(IMAGE_CACHE_ROOT, sourceId))
      } catch {
        continue
      }
      for (const file of files) {
        if (!CACHE_FILE_PATTERN.test(file)) continue
        try {
          const stat = await fs.stat(path.join(IMAGE_CACHE_ROOT, sourceId, file))
          if (!stat.isFile() || stat.size === 0) continue
          imageCacheEntries.set(imageCacheKey(sourceId, file), { sourceId, file, size: stat.size, at: stat.mtimeMs })
          imageCacheBytes += stat.size
        } catch { /* vanished while scanning */ }
      }
    }
    await evictImageCache(keepKey)
  })()
  return imageCacheLoaded
}

/**
 * Mark a cache hit as most-recently-used. The in-memory timestamp always
 * moves (eviction uses it); the file mtime (which survives restarts) is
 * refreshed at most once a minute per file so a scroll through a gallery does
 * not spam utimes calls.
 */
function touchImageCache(sourceId: string, file: string): void {
  const key = imageCacheKey(sourceId, file)
  const apply = (): void => {
    const entry = imageCacheEntries.get(key)
    if (entry === undefined) return
    const now = Date.now()
    const previous = entry.at
    entry.at = now
    if (now - previous < 60_000) return
    void fs.utimes(path.join(IMAGE_CACHE_ROOT, sourceId, file), new Date(now), new Date(now)).catch(() => {})
  }
  if (imageCacheEntries.has(key)) apply()
  else void loadImageCacheIndex(key).then(apply, () => {})
}

/** Remove least-recently-used cached files until the total fits the budget. */
async function evictImageCache(keepKey?: string): Promise<void> {
  if (imageCacheBytes <= imageCacheBudgetBytes) return
  const ordered = [...imageCacheEntries.values()].sort((a, b) => a.at - b.at)
  const victims: TemplateImageCacheEntry[] = []
  for (const entry of ordered) {
    if (imageCacheBytes <= imageCacheBudgetBytes) break
    const entryKey = imageCacheKey(entry.sourceId, entry.file)
    if (entryKey === keepKey) continue
    imageCacheEntries.delete(entryKey)
    imageCacheBytes -= entry.size
    victims.push(entry)
  }
  await Promise.all(victims.map(async entry => {
    try {
      await fs.rm(path.join(IMAGE_CACHE_ROOT, entry.sourceId, entry.file), { force: true })
    } catch {
      // Keep the file counted so the next pass retries the eviction.
      const entryKey = imageCacheKey(entry.sourceId, entry.file)
      if (!imageCacheEntries.has(entryKey)) {
        imageCacheEntries.set(entryKey, entry)
        imageCacheBytes += entry.size
      }
    }
  }))
}

/**
 * Record one newly cached image, then evict least-recently-used files until
 * the total fits the disk budget. Serialized so concurrent downloads never
 * race the shared accounting.
 */
function recordImageCacheWrite(sourceId: string, file: string, size: number): Promise<void> {
  const run = imageCacheWrites.then(async () => {
    const key = imageCacheKey(sourceId, file)
    await loadImageCacheIndex(key)
    const previous = imageCacheEntries.get(key)
    if (previous !== undefined) imageCacheBytes -= previous.size
    imageCacheEntries.set(key, { sourceId, file, size, at: Date.now() })
    imageCacheBytes += size
    await evictImageCache(key)
  })
  // Keep the chain alive even if one pass rejects; callers fire-and-forget.
  const safe = run.catch(() => {})
  imageCacheWrites = safe
  return safe
}

/** Resolve a registered source id to its fetch definition. */
function sourceDefOf(sourceId: string): TemplateSourceDef | undefined {
  return SOURCE_DEFS[sourceId]
}

/** Validate + normalize one raw upstream case; undefined when unusable. */
function normalizeCase(raw: unknown): TemplateCase | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const id = typeof record.id === 'number' && Number.isFinite(record.id)
    ? String(record.id)
    : typeof record.id === 'string'
      ? record.id.trim()
      : ''
  const title = typeof record.title === 'string' ? record.title.trim() : ''
  const prompt = typeof record.prompt === 'string' ? record.prompt.trim() : ''
  if (id === '' || title === '' || prompt === '') return undefined
  const category = typeof record.category === 'string' ? record.category : ''
  const rawImage = typeof record.image === 'string' ? record.image : ''
  const image = imageRefOf(rawImage)
  const categoryZh = typeof record.categoryZh === 'string' && record.categoryZh.trim() !== ''
    ? record.categoryZh.trim()
    : CATEGORY_ZH[category] ?? category
  return {
    id,
    title,
    prompt,
    category,
    categoryZh,
    styles: Array.isArray(record.styles) ? record.styles.map(String) : [],
    scenes: Array.isArray(record.scenes) ? record.scenes.map(String) : [],
    sourceLabel: typeof record.sourceLabel === 'string' ? record.sourceLabel : '',
    sourceUrl: typeof record.sourceUrl === 'string' ? record.sourceUrl : '',
    githubUrl: typeof record.githubUrl === 'string' ? record.githubUrl : '',
    image,
    featured: record.featured === true,
  }
}

/** Accept either a legacy bare file name or a safe absolute image URL. */
function imageRefOf(value: string): string {
  const raw = value.trim()
  if (/^https?:\/\//i.test(raw)) {
    if (raw.length > MAX_IMAGE_URL_LENGTH) return ''
    try {
      const url = new URL(raw)
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === ''
        ? url.toString()
        : ''
    } catch {
      return ''
    }
  }
  const name = raw.replace(/^\/+/, '').split('/').pop() ?? ''
  return IMAGE_FILE_PATTERN.test(name) ? name : ''
}

/** Parse a snapshot payload (bundled, refreshed cache, or fresh download). */
function parseSnapshot(payload: unknown): { cases: TemplateCase[]; repository: string; fetchedAt: string } | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const snapshot = payload as CasesSnapshot
  if (!Array.isArray(snapshot.cases)) return undefined
  const cases: TemplateCase[] = []
  for (const raw of snapshot.cases) {
    const normalized = normalizeCase(raw)
    if (normalized !== undefined) cases.push(normalized)
  }
  if (cases.length === 0) return undefined
  return {
    cases,
    repository: typeof snapshot.repository === 'string' && snapshot.repository !== '' ? snapshot.repository : 'freestylefly/awesome-gpt-image-2',
    fetchedAt: typeof snapshot.fetchedAt === 'string' && snapshot.fetchedAt !== '' ? snapshot.fetchedAt : '',
  }
}

/** Read + parse a snapshot file; undefined when missing/corrupt. */
async function readSnapshotFile(file: string): Promise<ReturnType<typeof parseSnapshot>> {
  try {
    return parseSnapshot(JSON.parse(await fs.readFile(file, 'utf8')))
  } catch {
    return undefined
  }
}

/**
 * The active template list of one source: the refreshed runtime copy wins, the
 * bundled snapshot is the always-available fallback. Memoized per source; a
 * successful refresh replaces that source's memo.
 */
export async function listTemplates(sourceId: string = DEFAULT_TEMPLATE_SOURCE_ID): Promise<TemplateListResult> {
  const def = sourceDefOf(sourceId)
  if (def === undefined) throw new Error(`未知的模板库来源：${sourceId}`)
  const memo = memos.get(sourceId)
  if (memo !== undefined) return memo
  const refreshed = await readSnapshotFile(path.join(REFRESHED_DIR, sourceId, 'cases.json'))
    ?? (def.legacySnapshotPath !== undefined ? await readSnapshotFile(LEGACY_SNAPSHOT_PATH) : undefined)
  if (refreshed !== undefined) {
    const period = sourceId === 'civitai' ? (await readCivitaiState(sourceId))?.period : undefined
    const result: TemplateListResult = { sourceId, ...refreshed, total: refreshed.cases.length, origin: 'refreshed', ...period === undefined ? {} : { period } }
    memos.set(sourceId, result)
    return result
  }
  const bundled = await readSnapshotFile(def.bundledPath)
  if (bundled !== undefined) {
    const result: TemplateListResult = { sourceId, ...bundled, total: bundled.cases.length, origin: 'bundled' }
    memos.set(sourceId, result)
    return result
  }
  const result: TemplateListResult = { sourceId, cases: [], total: 0, origin: 'bundled', repository: 'freestylefly/awesome-gpt-image-2', fetchedAt: '', ...sourceId === 'civitai' ? { period: (await readCivitaiState(sourceId))?.period ?? CIVITAI_PERIOD } : {} }
  memos.set(sourceId, result)
  return result
}

/**
 * Re-download one source's case list from its upstream mirror and persist it
 * as the runtime copy. Throws with a user-presentable message on failure; the
 * previous list (refreshed or bundled) stays active.
 */
export async function refreshTemplates(sourceId: string = DEFAULT_TEMPLATE_SOURCE_ID, options: { apiKey?: string; period?: CivitaiPeriod } = {}): Promise<TemplateRefreshResult> {
  if (sourceId === 'civitai') {
    const result = await refreshCivitaiSource({ apiKey: options.apiKey, period: options.period })
    return { sourceId, total: result.total, fetchedAt: result.fetchedAt, added: result.added, period: result.period, promptless: result.promptless, ...result.exhausted === true ? { exhausted: true } : {} }
  }
  const def = sourceDefOf(sourceId)
  if (def === undefined) throw new Error(`未知的模板库来源：${sourceId}`)
  if (def.refreshable === false || def.listUrl === undefined) {
    throw new Error('该模板库为随插件版本更新的内置快照，暂不支持在线刷新')
  }
  let response: Response
  try {
    response = await fetch(def.listUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch (error) {
    throw new Error(`无法连接模板库源站（${sourceId}）：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) throw new Error(`模板库源站拒绝请求（HTTP ${response.status}）`)
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('模板库源站返回了非 JSON 响应')
  }
  const parsed = parseSnapshot(payload)
  if (parsed === undefined) throw new Error('模板库源站数据格式无效')
  const fetchedAt = new Date().toISOString()
  const snapshot = {
    repository: parsed.repository,
    sourceUrl: def.listUrl,
    fetchedAt,
    totalCases: parsed.cases.length,
    cases: parsed.cases,
  }
  const target = path.join(REFRESHED_DIR, sourceId, 'cases.json')
  await fs.mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}`
  await fs.writeFile(tmp, JSON.stringify(snapshot), 'utf8')
  await fs.rename(tmp, target)
  const result: TemplateListResult = { sourceId, cases: parsed.cases, total: parsed.cases.length, origin: 'refreshed', repository: parsed.repository, fetchedAt }
  memos.set(sourceId, result)
  return { sourceId, total: parsed.cases.length, fetchedAt }
}

/** Per-source outcome of one background sync pass. */
export interface TemplateSyncReport {
  sourceId: string
  ok: boolean
  total: number
  error?: string
}

/** Fisher–Yates shuffle (returns a copy; never mutates the pool). */
function shuffled<T>(items: T[]): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const a = out[i]!
    out[i] = out[j]!
    out[j] = a
  }
  return out
}

/**
 * Draw up to `count` random cases across every source that has data,
 * round-robin between sources so one huge library cannot crowd out the
 * others, then shuffle the final pick. Reads memoized lists, so this never
 * touches the network — cheap enough for every shuffle click.
 */
export async function sampleTemplates(count: number = 9): Promise<TemplateSample[]> {
  const size = Math.min(12, Math.max(1, Math.floor(count) || 9))
  const pools: Array<{ sourceId: string; cases: TemplateCase[] }> = []
  for (const source of TEMPLATE_SOURCES) {
    try {
      const list = await listTemplates(source.id)
      // Prompt-less Civitai images are browsing-only: never seed a prompt with them.
      const usable = list.cases.filter(item => !isPromptlessCase(item))
      if (usable.length > 0) pools.push({ sourceId: source.id, cases: shuffled(usable) })
    } catch { /* an unusable source just contributes nothing */ }
  }
  const picks: TemplateSample[] = []
  for (let round = 0; picks.length < size && pools.some(pool => pool.cases.length > 0); round += 1) {
    const pool = pools[round % pools.length]!
    const picked = pool.cases.pop()
    if (picked !== undefined) picks.push({ sourceId: pool.sourceId, case: picked })
  }
  return shuffled(picks)
}

/** Serially refresh every registered source; one failure never stops the rest. */
export async function syncAllTemplates(): Promise<TemplateSyncReport[]> {
  const reports: TemplateSyncReport[] = []
  for (const source of TEMPLATE_SOURCES) {
    try {
      const def = sourceDefOf(source.id)
      if (def?.refreshable === false || def?.listUrl === undefined) {
        const bundled = await listTemplates(source.id)
        reports.push({ sourceId: source.id, ok: true, total: bundled.total })
        continue
      }
      const result = await refreshTemplates(source.id)
      reports.push({ sourceId: source.id, ok: true, total: result.total })
    } catch (error) {
      reports.push({ sourceId: source.id, ok: false, total: 0, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return reports
}

/** MIME type for a known image extension; undefined when the name has none. */
function mimeOfFile(file: string): string | undefined {
  switch (path.extname(file).toLowerCase()) {
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.png': return 'image/png'
    case '.webp': return 'image/webp'
    case '.gif': return 'image/gif'
    default: return undefined
  }
}

/** Sniff the five image formats the template proxy serves. */
function sniffImageMime(data: Buffer): string | undefined {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (data.length >= 6 && (data.subarray(0, 6).toString('ascii') === 'GIF87a' || data.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif'
  return undefined
}

/** True when an image reference is safe for a specific source. */
function isAllowedImageRef(def: TemplateSourceDef, ref: string): boolean {
  if (!/^https?:\/\//i.test(ref)) return IMAGE_FILE_PATTERN.test(ref) && !ref.includes('..')
  if (ref.length > MAX_IMAGE_URL_LENGTH || ref.includes('..')) return false
  try {
    const url = new URL(ref)
    return (url.protocol === 'http:' || url.protocol === 'https:')
      && url.username === ''
      && url.password === ''
      && (def.allowedImageHosts ?? []).includes(url.hostname.toLowerCase())
  } catch {
    return false
  }
}

/** All upstream URLs to try for one image reference. */
function imageUrlsOf(def: TemplateSourceDef, ref: string): string[] {
  if (/^https?:\/\//i.test(ref)) return (def.imageUrls ?? (value => [value]))(ref)
  if (def.imageBaseUrl === undefined) return []
  return [`${def.imageBaseUrl}${encodeURIComponent(ref)}`]
}

/** Cache file name: legacy bare names stay readable; remote URLs are hashed. */
function cacheFileOf(ref: string): string {
  if (IMAGE_FILE_PATTERN.test(ref) && !ref.includes('..')) return ref
  let ext = ''
  try {
    const url = new URL(ref)
    ext = path.extname(url.pathname).toLowerCase()
    if (!/^\.[a-z0-9]{2,5}$/.test(ext)) {
      const format = (url.searchParams.get('format') ?? '').toLowerCase()
      ext = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(format) ? `.${format}` : ''
    }
  } catch { /* hash below is enough */ }
  const hash = createHash('sha256').update(ref).digest('hex').slice(0, 32)
  return `${hash}${ext}`
}

/** Download one reference image into the source's disk cache; undefined on failure. */
async function fetchTemplateImage(def: TemplateSourceDef, ref: string, cacheFile: string, cacheDir: string): Promise<{ data: Buffer; mime: string } | undefined> {
  for (const url of imageUrlsOf(def, ref)) {
    let response: Response
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    } catch {
      continue
    }
    if (!response.ok) continue
    const declared = Number(response.headers.get('content-length') ?? 0)
    if (declared > MAX_IMAGE_BYTES) continue
    const data = Buffer.from(await response.arrayBuffer())
    if (data.byteLength === 0 || data.byteLength > MAX_IMAGE_BYTES) continue
    const headerMime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    const mime = headerMime !== undefined && /^image\/(png|jpeg|webp|gif)$/.test(headerMime)
      ? headerMime
      : sniffImageMime(data) ?? mimeOfFile(ref)
    if (mime === undefined) continue
    try {
      await fs.mkdir(cacheDir, { recursive: true })
      const target = path.join(cacheDir, cacheFile)
      const tmp = `${target}.tmp-${process.pid}`
      await fs.writeFile(tmp, data)
      await fs.rename(tmp, target)
      // Eviction runs behind the response: the image is already fetched and
      // the serialized writer keeps accounting consistent.
      void recordImageCacheWrite(path.basename(cacheDir), cacheFile, data.byteLength)
    } catch {
      // A cache-write failure must not lose the already-fetched bytes.
    }
    return { data, mime }
  }
  return undefined
}

/** Largest thumbnail the browser may upload; mirrors the history/gallery cache. */
const MAX_THUMB_BYTES = 128 * 1024

/**
 * Edge length of the browser-generated card thumbnails. It is part of the
 * on-disk file name and of the thumbnail URL, so bumping it invalidates every
 * older (smaller, blurrier) cached thumbnail at once.
 */
export const TEMPLATE_THUMB_EDGE = 384

/** Validated browser-generated JPEG thumbnail data URL → bytes. */
function decodeTemplateThumb(dataUrl: string): Buffer | undefined {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl.trim())
  if (match === null) return undefined
  const data = Buffer.from(match[1]!, 'base64')
  if (data.length === 0 || data.length > MAX_THUMB_BYTES) return undefined
  if (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) return undefined
  return data
}

/**
 * Cache file of a browser-generated template thumbnail. The name hashes the
 * image reference so any source id + reference pair is reproducible and the
 * route never touches a caller-chosen path.
 */
function thumbPathOf(sourceId: string, image: string): string | undefined {
  if (!isTemplateSourceId(sourceId)) return undefined
  const name = `${createHash('sha256').update(image).digest('hex').slice(0, 32)}-${TEMPLATE_THUMB_EDGE}.jpg`
  return path.join(THUMB_CACHE_ROOT, sourceId, name)
}

/** Verify a reference belongs to the source's active case list. */
async function knownImageRefOf(sourceId: string, image: string): Promise<boolean> {
  const def = sourceDefOf(sourceId)
  if (def === undefined || !isAllowedImageRef(def, image)) return false
  const list = await listTemplates(sourceId)
  return imageRefsOf(list).has(image)
}

/** Read a cached browser-generated thumbnail for one known reference image. */
export async function readTemplateThumb(sourceId: string, image: string): Promise<Buffer | undefined> {
  if (!await knownImageRefOf(sourceId, image)) return undefined
  const target = thumbPathOf(sourceId, image)
  if (target === undefined) return undefined
  try {
    return await fs.readFile(target)
  } catch {
    return undefined
  }
}

/** Store one browser-generated JPEG thumbnail; returns its cache file name. */
export async function saveTemplateThumb(sourceId: string, image: string, dataUrl: string): Promise<string | undefined> {
  if (!await knownImageRefOf(sourceId, image)) return undefined
  const target = thumbPathOf(sourceId, image)
  if (target === undefined) return undefined
  const data = decodeTemplateThumb(dataUrl)
  if (data === undefined) return undefined
  try {
    await fs.mkdir(path.dirname(target), { recursive: true })
    const tmp = `${target}.tmp-${process.pid}`
    await fs.writeFile(tmp, data)
    await fs.rename(tmp, target)
  } catch {
    return undefined
  }
  return path.basename(target)
}

/**
 * Read one reference image for a source's library. Cache hit → disk; miss →
 * fetch from that source's mirror, cache, and serve. Only file names present
 * in the active case list are served, so the route can never act as an open
 * proxy. Undefined when the name is unknown or the fetch failed.
 */
export async function readTemplateImage(sourceId: string, file: string): Promise<{ data: Buffer; mime: string } | undefined> {
  const def = sourceDefOf(sourceId)
  if (def === undefined) return undefined
  if (!isAllowedImageRef(def, file)) return undefined
  const list = await listTemplates(sourceId)
  if (!imageRefsOf(list).has(file)) return undefined
  const cacheDir = path.join(IMAGE_CACHE_ROOT, sourceId)
  const cacheFile = cacheFileOf(file)
  try {
    const data = await fs.readFile(path.join(cacheDir, cacheFile))
    const mime = mimeOfFile(cacheFile) ?? sniffImageMime(data)
    if (mime !== undefined) {
      touchImageCache(sourceId, cacheFile)
      return { data, mime }
    }
  } catch { /* fall through to legacy cache / download */ }
  if (def.legacyImageDir !== undefined && IMAGE_FILE_PATTERN.test(file)) {
    try {
      const data = await fs.readFile(path.join(LEGACY_IMAGE_DIR, file))
      const mime = mimeOfFile(file) ?? sniffImageMime(data)
      if (mime !== undefined) return { data, mime }
    } catch { /* fall through to download */ }
  }
  const cacheKey = `${sourceId}/${file}`
  const inflight = inflightImages.get(cacheKey)
  if (inflight !== undefined) return inflight
  const pending = fetchTemplateImage(def, file, cacheFile, cacheDir)
  inflightImages.set(cacheKey, pending)
  try {
    return await pending
  } finally {
    inflightImages.delete(cacheKey)
  }
}

/** Drop the in-memory list memos (tests). */
export function clearTemplateMemo(): void {
  memos.clear()
}

/** Test hook: await in-flight cache writes, then drop the cache index. */
export async function resetTemplateImageCacheForTests(): Promise<void> {
  await imageCacheWrites
  imageCacheEntries.clear()
  imageCacheBytes = 0
  imageCacheLoaded = undefined
}

/** Test hook: override the disk budget so eviction can be exercised cheaply. */
export function setTemplateImageBudgetForTests(bytes: number | undefined): void {
  imageCacheBudgetBytes = bytes !== undefined && Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : IMAGE_CACHE_BUDGET_BYTES
}
