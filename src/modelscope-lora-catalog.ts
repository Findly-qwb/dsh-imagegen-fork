/**
 * Dynamic ModelScope LoRA catalog from the web UI's paginated directory API.
 *
 * The official ModelScope AIGC page lists LoRAs through a real endpoint that
 * supports faceted filtering, name search and pagination; it is not a static
 * list:
 *   PUT /api/v1/dolphin/models
 *   {
 *     SingleCriterion: [{ category: aigc_type, predicate: equal, StringValue: LoRA },
 *                        { category: vision_foundation, predicate: equal, StringValue: all }],
 *     Criterion: [{ category: sub_vision_foundation, predicate: contains, values: ["QWEN_IMAGE_2_1"] }],
 *     Name: "search text",
 *     PageSize, PageNumber, SortBy: "AigcDefault"
 *   }
 *
 * Verified on 2026-12-28: `.cn` hosts ~5,526 QWEN_IMAGE_2_1, ~5,145 Z_IMAGE_TURBO,
 * ~682 MINIMAX_H3 and ~27,484 KREA_2_TURBO LoRAs; `.ai` is a SEPARATE upload
 * space (~1,639 / ~4,255 / ~123 / ~8,695) whose ids barely overlap with `.cn`.
 * Each site is therefore queried on its own host and never merged.
 *
 * The endpoint answers anonymous requests (no cookie required). Only the first
 * pages are fetched for the picker so a 100+ page base model does not block the
 * host; the platform's own Name search covers the long tail.
 *
 * Framework-free: shares the site/base helpers from `modelscope-loras.ts`.
 */

import { modelScopeSiteOf, modelScopeLoraBaseOf, type ModelScopeLoraBase } from './modelscope-loras.ts'

export interface ModelScopeCatalogLora {
  /** Canonical `owner/repo` model id from the model card. */
  id: string
  /** Human label shown in the picker. */
  label: string
  /** Star count on the model card. */
  stars: number
  /** Download count on the model card. */
  downloads: number
  /** Detected base checkpoint family (curated) or undefined for a dynamic filter. */
  base: ModelScopeLoraBase | undefined
  /** Which ModelScope site this catalog row came from. */
  site: 'ai' | 'cn'
  /** Cover / sample image URL served by ModelScope's own CDN, when published. */
  coverUrl?: string
  /** Trigger words documented by the LoRA's model card. */
  triggerWords: string[]
}

/** Same-origin proxy URL for a ModelScope cover image (browser CDN access may be blocked). */
export function modelScopeCoverProxyUrl(coverUrl: string | undefined, width?: number): string | undefined {
  if (coverUrl === undefined) return undefined
  const base = `/api/dsh-imagegen/lora/cover?url=${encodeURIComponent(coverUrl)}`
  return width === undefined ? base : `${base}&w=${encodeURIComponent(String(width))}`
}

const LORA_ID_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

interface CatalogCacheEntry {
  at: number
  items: readonly ModelScopeCatalogLora[]
}

const cache = new Map<string, CatalogCacheEntry>()
const pending = new Map<string, Promise<readonly ModelScopeCatalogLora[]>>()
const CACHE_TTL_MS = 15 * 60 * 1000
const DEFAULT_PAGE_SIZE = 50
/** Default picker list: the first 2 pages (100 rows) of the site's directory. */
const DEFAULT_PAGES = 2
/** Search results: one page is enough for a picker dropdown. */
const SEARCH_PAGE_SIZE = 30

/** ModelScope web domain for the directory endpoint of one site. */
export function modelScopeCatalogBaseUrl(site: 'ai' | 'cn'): string {
  // The apex modelscope.ai host refuses/times out for the dolphin directory;
  // www.modelscope.ai serves it (verified 2026-12-28: 200, ~1,299 MOSS LoRAs).
  return site === 'cn' ? 'https://www.modelscope.cn' : 'https://www.modelscope.ai'
}

/** Directory endpoint URL for a channel's ModelScope site. */
export function modelScopeCatalogUrl(apiUrl: string): string | undefined {
  const site = modelScopeSiteOf(apiUrl)
  return site === undefined ? undefined : `${modelScopeCatalogBaseUrl(site)}/api/v1/dolphin/models`
}

/** API-inference base value for one base family. */
function baseCatalogValue(base: ModelScopeLoraBase): string {
  switch (base) {
    case 'krea2': return 'KREA_2_TURBO'
    case 'qwen21': return 'QWEN_IMAGE_2_1'
    case 'zimage': return 'Z_IMAGE_TURBO'
    case 'minimax-h3': return 'MINIMAX_H3'
    case 'moss': return 'MOSS_IMAGE_SFT'
  }
}

/**
 * A catalog query target: either one of the curated base families or a raw
 * `sub_vision_foundation` filter value resolved dynamically from ModelScope's
 * model metadata (e.g. `SD_XL`, `MING_IMAGE_0_2_DESIGN`). Raw values arrive as
 * `{ filter }` so they can never be confused with a curated family key.
 */
export type ModelScopeCatalogTarget = ModelScopeLoraBase | { filter: string }

/** Curated value for a family key, or the raw filter string. */
export function catalogFilterValueOf(target: ModelScopeCatalogTarget): string {
  return typeof target === 'string' ? baseCatalogValue(target) : target.filter
}

/** Stable cache-key / identity string for a catalog target. */
function targetKeyOf(target: ModelScopeCatalogTarget): string {
  return typeof target === 'string' ? target : `filter:${target.filter}`
}

const MODEL_METADATA_TIMEOUT_MS = 20_000
const FILTER_CACHE_TTL_MS = 60 * 60 * 1000
/** Model id → dynamic filter value (or null when the model metadata has none). */
const resolvedFilters = new Map<string, { at: number; filter: string | null }>()
const resolvedPending = new Map<string, Promise<string | undefined>>()
const FILTER_PATTERN = /^[A-Z0-9][A-Z0-9_]{1,79}$/

/**
 * Resolve a ModelScope model's directory filter value from its public model
 * metadata (`GET /api/v1/models/<owner/repo>` → `SubVisionFoundation`, with
 * `AigcAttributes.SubVisionFoundation` as fallback). Queries the channel's own
 * site first, then falls back to the other ModelScope site because some
 * checkpoints are only uploaded to one of them. Cached for an hour; returns
 * undefined when the model is unknown or carries no usable value.
 */
export async function resolveModelScopeCatalogFilter(apiUrl: string, model: string, signal?: AbortSignal): Promise<string | undefined> {
  const site = modelScopeSiteOf(apiUrl)
  if (site === undefined) return undefined
  const id = model.trim()
  if (id === '' || !LORA_ID_PATTERN.test(id)) return undefined
  const cacheKey = `${site}\u0000${id.toLowerCase()}`
  const cached = resolvedFilters.get(cacheKey)
  if (cached !== undefined && Date.now() - cached.at < FILTER_CACHE_TTL_MS) return cached.filter ?? undefined
  const existing = resolvedPending.get(cacheKey)
  if (existing !== undefined) return existing
  const promise = (async (): Promise<string | undefined> => {
    const primary = modelScopeCatalogBaseUrl(site)
    const hosts = primary.endsWith('.cn') ? [primary, 'https://www.modelscope.ai'] : [primary, 'https://www.modelscope.cn']
    for (const host of hosts) {
      try {
        const response = await fetch(`${host}/api/v1/models/${id}`, {
          headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
          signal: signal === undefined ? AbortSignal.timeout(MODEL_METADATA_TIMEOUT_MS) : AbortSignal.any([signal, AbortSignal.timeout(MODEL_METADATA_TIMEOUT_MS)]),
        })
        if (!response.ok) continue
        const payload = await response.json().catch(() => undefined) as { Data?: Record<string, unknown> } | undefined
        const data = payload?.Data
        if (data === undefined || data === null) continue
        let value = typeof data.SubVisionFoundation === 'string' ? data.SubVisionFoundation.trim().toUpperCase() : ''
        if (value === '' && typeof data.AigcAttributes === 'string') {
          try {
            const attrs = JSON.parse(data.AigcAttributes) as { SubVisionFoundation?: unknown }
            if (typeof attrs.SubVisionFoundation === 'string') value = attrs.SubVisionFoundation.trim().toUpperCase()
          } catch { /* ignore malformed attributes */ }
        }
        if (FILTER_PATTERN.test(value)) {
          resolvedFilters.set(cacheKey, { at: Date.now(), filter: value })
          return value
        }
      } catch { /* try the next host */ }
    }
    resolvedFilters.set(cacheKey, { at: Date.now(), filter: null })
    return undefined
  })()
  resolvedPending.set(cacheKey, promise)
  void promise.finally(() => resolvedPending.delete(cacheKey))
  return promise
}

/** The catalog target for a ModelScope model: curated family first, else the
 *  dynamically resolved SubVisionFoundation filter value. Undefined when the
 *  model is neither curated nor has usable metadata. */
export async function resolveModelScopeCatalogTarget(apiUrl: string, model: string, signal?: AbortSignal): Promise<ModelScopeCatalogTarget | undefined> {
  const base = modelScopeLoraBaseOf(model)
  if (base !== undefined) return base
  const filter = await resolveModelScopeCatalogFilter(apiUrl, model, signal)
  return filter === undefined ? undefined : { filter }
}

interface FetchCatalogPageResult {
  models: unknown[]
  totalCount: number | undefined
}

/** Fetch one page of the paginated LoRA directory. */
async function fetchCatalogPage(apiUrl: string, baseValue: string, page: number, pageSize: number, name: string, signal?: AbortSignal): Promise<FetchCatalogPageResult | undefined> {
  const endpoint = modelScopeCatalogUrl(apiUrl)
  if (endpoint === undefined) return undefined
  const body = {
    PageSize: pageSize,
    PageNumber: page,
    SortBy: 'AigcDefault',
    Target: '',
    IsAigc: true,
    Name: name,
    SingleCriterion: [
      { category: 'aigc_type', DateType: 'string', predicate: 'equal', StringValue: 'LoRA' },
      { category: 'vision_foundation', DateType: 'string', predicate: 'equal', StringValue: 'all' },
    ],
    Criterion: [
      { category: 'sub_vision_foundation', predicate: 'contains', values: [baseValue] },
    ],
    IsStar: false,
  }
  const response = await fetch(endpoint, {
    method: 'PUT',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) return undefined
  const payload = await response.json().catch(() => undefined) as { Data?: { Model?: { Models?: unknown, TotalCount?: unknown } } } | undefined
  const model = payload?.Data?.Model
  if (model === undefined || model === null || typeof model !== 'object') return undefined
  return {
    models: Array.isArray(model.Models) ? model.Models : [],
    totalCount: typeof model.TotalCount === 'number' ? model.TotalCount : undefined,
  }
}

interface ParseCatalogAttributes {
  SubVisionFoundation?: unknown
}

/** Extract canonical id, label and stats from one raw catalog row. */
function parseCatalogItem(item: unknown, site: 'ai' | 'cn', preferredBase: ModelScopeLoraBase | undefined): ModelScopeCatalogLora | undefined {
  if (!item || typeof item !== 'object') return undefined
  const record = item as Record<string, unknown>
  const museInfo = record.MuseInfo
  const museModel = museInfo && typeof museInfo === 'object' ? (museInfo as Record<string, unknown>).model : undefined
  const model = museModel && typeof museModel === 'object' ? museModel as Record<string, unknown> : {}
  const id = typeof model.modelName === 'string' ? model.modelName : typeof record.Name === 'string' ? record.Name : typeof record.Path === 'string' ? record.Path : ''
  if (!LORA_ID_PATTERN.test(id)) return undefined
  const attrString = typeof record.AigcAttributes === 'string' ? record.AigcAttributes : JSON.stringify(record.AigcAttributes ?? {})
  let attributes: ParseCatalogAttributes | undefined
  try {
    attributes = JSON.parse(attrString) as ParseCatalogAttributes | undefined
  } catch {
    attributes = undefined
  }
  let base = preferredBase
  const subFoundation = attributes?.SubVisionFoundation
  const stableSubVersion = typeof model.stableDiffusionSubVersion === 'string' ? model.stableDiffusionSubVersion : undefined
  const resolvedBase = typeof subFoundation === 'string' && subFoundation.trim() !== '' ? subFoundation.trim() : stableSubVersion ?? ''
  if (resolvedBase !== '') {
    const detected = modelScopeLoraBaseOf(resolvedBase)
    if (detected !== undefined) base = detected
  }
  const label = typeof model.modelShowName === 'string' && model.modelShowName.trim() !== ''
    ? model.modelShowName.trim()
    : typeof record.Name === 'string' ? record.Name : id
  const stars = typeof model.favoriteCount === 'number' ? model.favoriteCount : 0
  const downloads = typeof model.downloadedCount === 'number' ? model.downloadedCount : 0
  // Official AIGC gallery uses MuseInfo.versions[0].coverImages[0].url.
  // Moderation status lives on `csiJobStatus` (real API field; `csiStatus` is
  // kept as a fallback for older fixtures) — AUDITING/REJECTED covers are
  // skipped so the gallery never shows unapproved images.
  const versions = museInfo && typeof museInfo === 'object' && Array.isArray((museInfo as Record<string, unknown>).versions)
    ? (museInfo as Record<string, unknown>).versions as unknown[]
    : []
  let coverUrl: string | undefined
  for (const version of versions) {
    if (!version || typeof version !== 'object') continue
    const covers = (version as Record<string, unknown>).coverImages
    if (!Array.isArray(covers)) continue
    for (const cover of covers) {
      if (!cover || typeof cover !== 'object') continue
      const entry = cover as Record<string, unknown>
      const status = typeof entry.csiJobStatus === 'string' ? entry.csiJobStatus
        : typeof entry.csiStatus === 'string' ? entry.csiStatus : ''
      if (status === 'AUDITING' || status === 'REJECTED') continue
      const url = typeof entry.url === 'string' && /^https?:\/\//.test(entry.url) ? entry.url : ''
      if (url !== '' && !/\.(?:mp4|webm)(?:\?|$)/i.test(url)) { coverUrl = url; break }
    }
    if (coverUrl !== undefined) break
  }
  const triggerWords = Array.isArray(record.TriggerWords)
    ? [...new Set(record.TriggerWords.filter((word): word is string => typeof word === 'string' && word.trim() !== '').map(word => word.trim()))]
    : []
  return { id, label, stars, downloads, base, site, ...coverUrl === undefined ? {} : { coverUrl }, triggerWords }
}

/** Sort a catalog by popularity so the most useful rows surface first. */
function sortCatalog(items: ModelScopeCatalogLora[]): ModelScopeCatalogLora[] {
  items.sort((a, b) => {
    if (a.stars !== b.stars) return b.stars - a.stars
    if (a.downloads !== b.downloads) return b.downloads - a.downloads
    return a.id.localeCompare(b.id)
  })
  return items
}

/** Fetch and merge a bounded number of directory pages for one base model.
 *  The gallery only shows entries with a published cover image, matching the
 *  official AIGC image-generation picker. */
async function fetchCatalogPages(apiUrl: string, target: ModelScopeCatalogTarget, pageCount: number, pageSize: number, name: string, signal?: AbortSignal): Promise<readonly ModelScopeCatalogLora[]> {
  const site = modelScopeSiteOf(apiUrl) ?? 'cn'
  const baseValue = catalogFilterValueOf(target)
  const preferredBase = typeof target === 'string' ? target : undefined
  const merged = new Map<string, ModelScopeCatalogLora>()
  const pages = Array.from({ length: Math.max(1, pageCount) }, (_, index) => index + 1)
  const results = await Promise.all(pages.map(page => fetchCatalogPage(apiUrl, baseValue, page, pageSize, name, signal)))
  for (const result of results) {
    if (result === undefined) continue
    for (const item of result.models) {
      const row = parseCatalogItem(item, site, preferredBase)
      if (row !== undefined && row.coverUrl !== undefined && !merged.has(row.id)) merged.set(row.id, row)
    }
  }
  return sortCatalog([...merged.values()])
}

/**
 * Dynamic LoRA catalog for a channel's base model: the first pages of that
 * site's own directory, sorted by popularity. Each ModelScope site is queried
 * on its own host, so `.cn` and `.ai` never bleed into each other.
 */
export async function fetchModelScopeCatalog(apiUrl: string, target: ModelScopeCatalogTarget, signal?: AbortSignal): Promise<readonly ModelScopeCatalogLora[]> {
  const targetKey = targetKeyOf(target)
  const site = modelScopeSiteOf(apiUrl)
  if (site === undefined) return []
  const endpoint = `${modelScopeCatalogBaseUrl(site)}/api/v1/dolphin/models`
  const key = `${endpoint}\u0000${targetKey}\u0000catalog`
  const now = Date.now()
  const cached = cache.get(key)
  if (cached !== undefined && now - cached.at < CACHE_TTL_MS) return cached.items
  const existing = pending.get(key)
  if (existing !== undefined) return existing
  const promise = (async () => {
    try {
      const items = await fetchCatalogPages(apiUrl, target, DEFAULT_PAGES, DEFAULT_PAGE_SIZE, '', signal)
      cache.set(key, { at: now, items })
      return items
    } catch (error) {
      if (error && (error as Error).name === 'AbortError') return []
      throw error
    }
  })()
  pending.set(key, promise)
  void promise.finally(() => pending.delete(key))
  return promise
}

/**
 * Search the site's LoRA directory by name for a base model. Uses ModelScope's
 * own `Name` filter so the long tail of a 5,000+ LoRA base stays reachable.
 * Results are cached briefly (same 15-minute TTL as the top list) so repeated
 * keystrokes and reopening the gallery do not re-hit the host route.
 */
export async function searchModelScopeCatalog(apiUrl: string, target: ModelScopeCatalogTarget, query: string, signal?: AbortSignal): Promise<readonly ModelScopeCatalogLora[]> {
  const targetKey = targetKeyOf(target)
  const trimmed = query.trim()
  if (trimmed === '' || modelScopeSiteOf(apiUrl) === undefined) return []
  const site = modelScopeSiteOf(apiUrl)!
  const endpoint = `${modelScopeCatalogBaseUrl(site)}/api/v1/dolphin/models`
  const key = `${endpoint}\u0000${targetKey}\u0000search\u0000${trimmed.toLowerCase()}`
  const now = Date.now()
  const cached = cache.get(key)
  if (cached !== undefined && now - cached.at < CACHE_TTL_MS) return cached.items
  const existing = pending.get(key)
  if (existing !== undefined) return existing
  const promise = (async () => {
    try {
      const items = await fetchCatalogPages(apiUrl, target, 1, SEARCH_PAGE_SIZE, trimmed.slice(0, 60), signal)
      cache.set(key, { at: now, items })
      return items
    } catch (error) {
      if (error && (error as Error).name === 'AbortError') return []
      throw error
    }
  })()
  pending.set(key, promise)
  void promise.finally(() => pending.delete(key))
  return promise
}

/** Clear the in-memory catalog cache (tests and manual refresh). */
export function clearModelScopeCatalogCache(): void {
  cache.clear()
  pending.clear()
  resolvedFilters.clear()
  resolvedPending.clear()
}
