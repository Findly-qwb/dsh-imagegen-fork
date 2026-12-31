/**
 * Prompt-template library overlay: a multi-source, searchable, category-
 * filtered gallery. Each registered source (TEMPLATE_SOURCES) renders as its
 * own tab with an independent list, refresh state, and image pool; case lists
 * are served by the host (bundled snapshot, optionally refreshed online or
 * auto-synced in the background) and reference images load lazily through the
 * host's caching proxy, so browsing progressively mirrors the gallery onto the
 * local disk. Templates can be starred; favorites persist host-side as full
 * case snapshots and are reachable through a top-level tab grouped by source.
 * Picking a template hands its prompt back and closes the library.
 */

import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { BookOpen, Maximize2, Minimize2 } from 'lucide-react'
import { StudioActionButton } from './StudioActionButton.tsx'
import { createPortal } from 'react-dom'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ImageGenApi } from './api.ts'
import { errorMessage, tt } from './helpers.ts'
import { useImageGenLanguageTick } from './use-language.ts'
import { CIVITAI_PERIODS, DEFAULT_CIVITAI_PERIOD, TEMPLATE_SOURCES, TEMPLATES_API, isCivitaiPeriod, isPromptlessTemplate, type CivitaiPeriod, type TemplateCase, type TemplateFavorite, type TemplateListResult, type TemplateOrigin } from '../protocol.ts'
import { DRAWER_WIDTH_KEY, readDrawerWidth, readRecentTemplates, rememberTemplate, type TemplateApplyMode, type TemplateEntry } from './template-library-state.ts'
import css from './templates.module.css'

/** Maturity levels the Civitai source carries; its category IS this level. */
const CIVITAI_LEVELS = ['None', 'Soft', 'Mature', 'X'] as const
type CivitaiLevel = typeof CIVITAI_LEVELS[number]
/** Select options: each value lists the maturity levels it shows. */
const CIVITAI_FILTERS: ReadonlyArray<{ id: string; levels: ReadonlyArray<CivitaiLevel> }> = [
  { id: 'all', levels: CIVITAI_LEVELS },
  { id: 'pg', levels: ['None'] },
  { id: 'pg13', levels: ['None', 'Soft'] },
  { id: 'mature', levels: ['None', 'Soft', 'Mature'] },
  { id: 'adult', levels: ['Mature', 'X'] },
]


/** Detail-view selection keeps its source so proxy URLs and stars stay scoped. */
interface SelectedTemplate extends TemplateEntry {}

/** Concurrent image downloads while caching the whole gallery offline. */
const CACHE_ALL_CONCURRENCY = 4

/** Cards rendered per batch; the next batch loads as the grid scrolls near the end. */
const GRID_PAGE_SIZE = 60

/** Stable favorites key of one case within a source. */
function favoriteKeyOf(sourceId: string, item: TemplateCase): string {
  return `${sourceId}:${item.id}`
}

/** Same-origin URL of one case's reference image (host caching proxy). */
export function templateImageUrl(sourceId: string, item: Pick<TemplateCase, 'image'>): string {
  return `${TEMPLATES_API.image}/${encodeURIComponent(sourceId)}/${encodeURIComponent(item.image)}`
}

/** Edge length of the card thumbnails; must match TEMPLATE_THUMB_EDGE in templates-store.ts. */
const THUMB_EDGE = 384
const THUMB_QUALITY = 0.82

/** Snapshot a picked template case for persistence beside a history entry. */
export function templateOriginOf(entry: TemplateEntry): TemplateOrigin {
  const { item } = entry
  return {
    sourceId: entry.sourceId,
    id: item.id,
    title: item.title,
    image: item.image,
    category: item.category,
    categoryZh: item.categoryZh,
    sourceLabel: item.sourceLabel,
  }
}

/** Same-origin URL of the cached card thumbnail for one reference image.
 *  The `v` query carries the thumbnail edge so a future size bump invalidates
 *  the browser's cached copy of the previous (smaller) thumbnails too. */
export function templateThumbUrl(sourceId: string, item: Pick<TemplateCase, 'image'>): string {
  return `${TEMPLATES_API.thumbnail}/${encodeURIComponent(sourceId)}/${encodeURIComponent(item.image)}?v=${THUMB_EDGE}`
}

/** Internal aliases used by this module. */
const imageUrlOf = templateImageUrl
const thumbUrlOf = templateThumbUrl

/** References known to have no usable thumbnail cache this session. */
const thumbUnavailable = new Set<string>()

/**
 * Generate one small JPEG thumbnail in the browser and upload it to the host
 * cache. Serialized through a short queue so a page of cards never decodes a
 * burst of full-size originals at once. Returns the cached URL or undefined.
 */
let thumbTail: Promise<void> = Promise.resolve()
function makeTemplateThumb(api: ImageGenApi, sourceId: string, item: TemplateCase, cancelled: () => boolean): Promise<string | undefined> {
  const task = thumbTail.then(async (): Promise<string | undefined> => {
    if (cancelled()) return undefined
    if (typeof api.saveTemplateThumbnail !== 'function') return undefined
    const original = imageUrlOf(sourceId, item)
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const image = new Image()
        image.onload = () => {
          try {
            const width0 = image.naturalWidth || 1
            const height0 = image.naturalHeight || 1
            const scale = Math.min(1, THUMB_EDGE / Math.max(width0, height0))
            const canvas = document.createElement('canvas')
            canvas.width = Math.max(1, Math.round(width0 * scale))
            canvas.height = Math.max(1, Math.round(height0 * scale))
            const context = canvas.getContext('2d')
            if (context === null) { reject(new Error('canvas unavailable')); return }
            context.drawImage(image, 0, 0, canvas.width, canvas.height)
            const encoded = canvas.toDataURL('image/jpeg', THUMB_QUALITY)
            if (!encoded.startsWith('data:image/jpeg;base64,')) { reject(new Error('thumbnail encoding failed')); return }
            resolve(encoded)
          } catch (error) { reject(error) }
        }
        image.onerror = () => reject(new Error('image decode failed'))
        image.src = original
      })
      if (cancelled()) return undefined
      const saved = await api.saveTemplateThumbnail(sourceId, item.image, dataUrl)
      return saved
    } catch {
      return undefined
    }
  })
  thumbTail = task.then(() => {}, () => {})
  return task
}

/** A card thumbnail that prefers the small cached JPEG and falls back to the
 *  original (generating + uploading the cache once when it is a miss). */
function TemplateThumb(props: { api: ImageGenApi; sourceId: string; item: TemplateCase }) {
  const key = `${props.sourceId}\u0000${props.item.image}`
  const original = imageUrlOf(props.sourceId, props.item)
  const thumb = thumbUrlOf(props.sourceId, props.item)
  const canThumb = typeof props.api?.saveTemplateThumbnail === 'function' && !thumbUnavailable.has(key)
  // State follows the reference key: a refreshed case list can reuse an id
  // with a different image, so stale src/failed values must reset.
  const [state, setState] = useState<{ key: string; src: string; failed: boolean }>(() => ({
    key,
    src: canThumb ? thumb : original,
    failed: false,
  }))
  const src = state.key === key ? state.src : (canThumb ? thumb : original)
  const failed = state.key === key && state.failed
  const aliveRef = useRef(true)
  const currentKeyRef = useRef(key)
  const triedKeyRef = useRef('')
  currentKeyRef.current = key
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])
  useEffect(() => {
    // A refreshed list may swap the image behind the same card key; keep the
    // state in sync so the new thumbnail is fetched (or the miss re-checked).
    if (!aliveRef.current || state.key === key) return
    const next = canThumb ? thumb : original
    setState({ key, src: next, failed: false })
  }, [key, state.key, canThumb, thumb, original])
  if (props.item.image === '' || failed) {
    return (
      <span className={css.thumbPlaceholder} aria-hidden="true">
        <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
      </span>
    )
  }
  return (
    <img
      className={css.thumb}
      src={src}
      alt={props.item.title}
      loading="lazy"
      decoding="async"
      onError={() => {
        if (src !== original) {
          setState({ key, src: original, failed: false })
          if (triedKeyRef.current !== key) {
            triedKeyRef.current = key
            void makeTemplateThumb(props.api, props.sourceId, props.item, () => !aliveRef.current).then(url => {
              // Unmounted or reused for another reference: do not poison the
              // shared unavailable set with a merely cancelled task.
              if (!aliveRef.current || currentKeyRef.current !== key) return
              if (url === undefined) { thumbUnavailable.add(key); return }
              setState({ key, src: `${url}?v=${Date.now()}`, failed: false })
            })
          }
          return
        }
        setState({ key, src: original, failed: true })
      }}
    />
  )
}

/** Card-corner star toggle; the click must not open the detail view. Rendered
 *  as a span (a button cannot nest inside the card button). */
function FavoriteStar(props: { active: boolean; title: string; onToggle: () => void }) {
  return (
    <span
      role="button"
      tabIndex={0}
      className={css.favStar}
      data-active={props.active ? '' : undefined}
      aria-label={props.title}
      title={props.title}
      onClick={(event) => { event.stopPropagation(); props.onToggle() }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.stopPropagation()
        event.preventDefault()
        props.onToggle()
      }}
    >
      <svg viewBox="0 0 24 24" width="15" height="15" fill={props.active ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.6 9.7l5.8-.8z"/></svg>
    </span>
  )
}

/**
 * One grid card. Memoized so typing in the search box or toggling a star only
 * re-renders the cards whose props actually changed; `lang` (the locale tick)
 * forces localized badges to follow a DSH language switch.
 */
const TemplateCard = memo(function TemplateCard(props: {
  api: ImageGenApi
  sourceId: string
  item: TemplateCase
  active: boolean
  lang: number
  onOpen: (sourceId: string, item: TemplateCase) => void
  onToggleFavorite: (sourceId: string, item: TemplateCase) => void
}) {
  const { api, sourceId, item, active } = props
  const readOnly = isPromptlessTemplate(item)
  return <button
    type="button"
    className={css.card}
    data-promptless={readOnly ? '' : undefined}
    onClick={() => { props.onOpen(sourceId, item) }}
  >
    <span className={css.thumbWrap}>
      <TemplateThumb api={api} sourceId={sourceId} item={item} />
      {item.featured ? <span className={css.featuredBadge}>{tt('templates.featured')}</span> : null}
      {readOnly ? <span className={css.promptlessBadge}>{tt('templates.civitai.noPrompt')}</span> : null}
      <FavoriteStar
        active={active}
        title={active ? tt('templates.favoriteRemove') : tt('templates.favoriteAdd')}
        onToggle={() => { props.onToggleFavorite(sourceId, item) }}
      />
    </span>
    <span className={css.cardBody}>
      <span className={css.cardTitle}>{item.title}</span>
      <span className={css.cardMeta}>
        <span className={css.cardCategory}>{item.categoryZh || item.category}</span>
        {item.sourceLabel !== '' ? <span className={css.cardSource}>{item.sourceLabel}</span> : null}
      </span>
    </span>
  </button>
})

/** Shared floating entry, positioned inside the active creation workspace. */
export function TemplateLibraryButton(props: { onClick: () => void; expanded: boolean; placement?: 'floating' | 'toolbar' }): React.JSX.Element {
  if (props.placement === 'toolbar') return <StudioActionButton icon={<BookOpen />} data-template-library-trigger="" aria-label={tt('templates.open')} aria-haspopup="dialog" aria-expanded={props.expanded} onClick={props.onClick}>{tt('templates.shortLabel')}</StudioActionButton>
  return <button type="button" className={css.floatingEntry} data-template-library-trigger="" data-label={tt('templates.shortLabel')} aria-label={tt('templates.open')} aria-haspopup="dialog" aria-expanded={props.expanded} onPointerDown={event => event.stopPropagation()} onClick={props.onClick}>
    <BookOpen size={18} aria-hidden="true" />
  </button>
}

/** The shared wide drawer. Existing callers keep the same prompt callback. */
export function TemplateLibrary(props: {
  api: ImageGenApi
  /** Hand a picked prompt back to the studio form and close the library.
   *  The optional third argument identifies the applied template so the
   *  studio can show its reference image beside the prompt. */
  onUse: (prompt: string, mode?: TemplateApplyMode, template?: TemplateEntry) => void
  anchor?: HTMLElement | null
  hasExistingPrompt?: boolean
  appendOnly?: boolean
  privacyMode?: boolean
  onClose: () => void
}) {
  const { api, onUse, onClose } = props
  // Re-render localized card badges when the DSH language changes.
  const lang = useImageGenLanguageTick()
  const shellRef = useRef<HTMLElement>(null)
  const detailRef = useRef<HTMLElement>(null)
  const [bounds, setBounds] = useState<CSSProperties>({})
  const [widthRatio, setWidthRatio] = useState(readDrawerWidth)
  const [fullscreen, setFullscreen] = useState(false)
  const [resizing, setResizing] = useState(false)
  const overlayRef = useRef<HTMLDivElement>(null)
  const requestedSources = useRef(new Set<string>())
  const previousFocus = useRef(document.activeElement as HTMLElement | null)
  const [recents, setRecents] = useState(readRecentTemplates)
  const [recentView, setRecentView] = useState(false)
  const [searchAll, setSearchAll] = useState(false)
  const [activeSource, setActiveSource] = useState(TEMPLATE_SOURCES[0]!.id)
  const [lists, setLists] = useState<Record<string, TemplateListResult>>({})
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>({})
  const [favorites, setFavorites] = useState<TemplateFavorite[]>([])
  const [favoriteError, setFavoriteError] = useState<string | null>(null)
  const favoriteQueue = useRef<Promise<TemplateFavorite[]>>(Promise.resolve([]))
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [favoritesView, setFavoritesView] = useState(false)
  const [selected, setSelected] = useState<SelectedTemplate | null>(null)
  const [copied, setCopied] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [cacheAll, setCacheAll] = useState<{ running: boolean; done: number; total: number }>({ running: false, done: 0, total: 0 })
  /** Civitai maturity filter (client-side over the already pulled list). */
  const [civitaiFilter, setCivitaiFilter] = useState('all')
  /** Civitai time window; changing it pulls the first page for that window. */
  const [civitaiPeriod, setCivitaiPeriod] = useState<CivitaiPeriod>(DEFAULT_CIVITAI_PERIOD)
  /**
   * Include Civitai images whose uploader stored no prompt. Off by default so
   * the library stays a prompt collection; on, the cards mirror the site feed
   * and prompt-less ones are read-only.
   */
  const [includePromptless, setIncludePromptless] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  /**
   * Cards rendered per batch. A full-source empty search holds ~2600 cases;
   * mounting every card at once creates tens of thousands of DOM nodes, so the
   * grid grows in batches as it scrolls near the end.
   */
  const [gridPage, setGridPage] = useState<{ key: string; count: number }>({ key: '', count: GRID_PAGE_SIZE })

  const list = lists[activeSource]
  const specialView = favoritesView || recentView
  const sourceIds = searchAll ? TEMPLATE_SOURCES.map(source => source.id) : [activeSource]
  const loadError = specialView ? null : sourceIds.map(id => loadErrors[id]).filter(Boolean).join(' · ') || null
  const loading = !specialView && sourceIds.some(id => lists[id] === undefined && !loadErrors[id])

  /** Fetch one source's list into the per-source cache. */
  const loadSource = useCallback((sourceId: string, retry = false): void => {
    if (!retry && requestedSources.current.has(sourceId)) return
    requestedSources.current.add(sourceId)
    setLoadErrors(current => ({ ...current, [sourceId]: '' }))
    api.templatesList(sourceId)
      .then(result => {
        setLists(current => ({ ...current, [sourceId]: result }))
        setLoadErrors(current => ({ ...current, [sourceId]: '' }))
        if (sourceId === 'civitai' && isCivitaiPeriod(result.period)) setCivitaiPeriod(result.period)
      })
      .catch(caught => { setLoadErrors(current => ({ ...current, [sourceId]: errorMessage(caught) })) })
  }, [api])

  // Load the first source plus the favorites on open; focus the search box.
  useEffect(() => {
    loadSource(TEMPLATE_SOURCES[0]!.id)
    let disposed = false
    favoriteQueue.current = api.favoritesList().then(entries => {
      if (!disposed) setFavorites(entries)
      return entries
    }).catch(caught => {
      if (!disposed) setFavoriteError(`${tt('templates.favorites')}: ${errorMessage(caught)}`)
      return []
    })
    searchRef.current?.focus()
    return () => { disposed = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const switchSource = (sourceId: string): void => {
    if (sourceId === activeSource && !specialView && !searchAll) return
    setActiveSource(sourceId)
    setCategory('')
    setFavoritesView(false)
    setRecentView(false)
    setSearchAll(false)
    setSelected(null)
    setNotice(null)
    if (lists[sourceId] === undefined) loadSource(sourceId)
  }

  // Bound the portal to the active work area rather than covering the host shell.
  useEffect(() => {
    const anchor = props.anchor
    if (!anchor) return
    const measure = (): void => {
      const rect = anchor.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) setBounds({ left: rect.left, top: rect.top, width: rect.width, height: rect.height, right: 'auto', bottom: 'auto' })
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(anchor)
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); window.removeEventListener('scroll', measure, true) }
  }, [props.anchor])

  useEffect(() => {
    if (searchAll && !specialView) TEMPLATE_SOURCES.forEach(source => loadSource(source.id))
  }, [loadSource, searchAll, specialView])

  useEffect(() => {
    const previous = previousFocus.current
    return () => { if (previous?.isConnected) previous.focus() }
  }, [])

  useEffect(() => {
    if (shellRef.current) shellRef.current.inert = selected !== null
    if (selected !== null) detailRef.current?.focus()
    else searchRef.current?.focus()
  }, [selected])

  const changeWidth = (value: number): void => {
    const next = Math.max(0.55, Math.min(1, value))
    setWidthRatio(next)
    try { window.localStorage.setItem(DRAWER_WIDTH_KEY, String(next)) } catch { /* optional preference */ }
  }

  /** Every favorite keeps its source so the favorites tab can group libraries. */
  const favoriteItems = useMemo<TemplateEntry[]>(
    () => favorites.map(entry => ({ sourceId: entry.sourceId, item: entry.case })),
    [favorites],
  )
  // Keep typing responsive on large lists: the input stays immediate while the
  // (expensive) filter over every visible case runs against a deferred value.
  const deferredQuery = useDeferredValue(query)
  const visibleItems = useMemo<TemplateEntry[]>(() => {
    if (favoritesView) return favoriteItems
    if (recentView) return recents
    const raw: TemplateEntry[] = searchAll
      ? TEMPLATE_SOURCES.flatMap(source => (lists[source.id]?.cases ?? []).map(item => ({ sourceId: source.id, item })))
      : (list?.cases ?? []).map(item => ({ sourceId: activeSource, item }))
    // Civitai rows are filtered by maturity level in the browser: the host
    // always pulls every level, so switching the filter is instant.
    if (searchAll || activeSource === 'civitai') {
      const levels = CIVITAI_FILTERS.find(entry => entry.id === civitaiFilter)?.levels ?? CIVITAI_LEVELS
      const byLevel = raw.filter(({ item }) => !CIVITAI_LEVELS.includes(item.category as CivitaiLevel) || levels.includes(item.category as CivitaiLevel))
      // Prompt-less Civitai images are hidden unless the user opts in; other
      // sources never carry the marker.
      return includePromptless ? byLevel : byLevel.filter(({ item }) => !isPromptlessTemplate(item))
    }
    return raw
  }, [activeSource, civitaiFilter, favoriteItems, favoritesView, includePromptless, recentView, recents, searchAll, lists, list])
  /** Civitai rows in the active list that have no prompt metadata. */
  const promptlessCount = useMemo(
    () => (activeSource === 'civitai' ? (list?.cases ?? []).filter(item => isPromptlessTemplate(item)).length : 0),
    [activeSource, list],
  )
  const favKeys = useMemo(() => new Set(favorites.map(entry => entry.key)), [favorites])

  const categories = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>()
    for (const { item } of visibleItems) {
      const entry = counts.get(item.category) ?? { label: item.categoryZh || item.category, count: 0 }
      entry.count += 1
      counts.set(item.category, entry)
    }
    return [...counts.entries()].map(([key, value]) => ({ key, label: value.label, count: value.count }))
  }, [visibleItems])

  const filtered = useMemo(() => {
    const needle = deferredQuery.trim().toLowerCase()
    return visibleItems.filter(({ item }) => {
      if (category !== '' && item.category !== category) return false
      if (needle === '') return true
      if (isPromptlessTemplate(item)) {
        // Prompt-less cards only carry a synthetic title/tags, so match those
        // and the author rather than the internal placeholder marker.
        return item.title.toLowerCase().includes(needle) || item.sourceLabel.toLowerCase().includes(needle)
      }
      return item.title.toLowerCase().includes(needle)
        || item.prompt.toLowerCase().includes(needle)
        || item.sourceLabel.toLowerCase().includes(needle)
    })
  }, [visibleItems, deferredQuery, category])

  // Paged grid: a full-source empty search can hold thousands of cases, so
  // only one batch of cards is mounted at a time and more load on scroll.
  const gridKey = `${favoritesView ? 'favorites' : recentView ? 'recent' : searchAll ? 'all' : activeSource}\u0000${category}\u0000${deferredQuery}`
  const gridLimit = gridPage.key === gridKey ? gridPage.count : GRID_PAGE_SIZE
  const pagedFiltered = favoritesView ? filtered : filtered.slice(0, gridLimit)
  const hasMoreCards = !favoritesView && gridLimit < filtered.length
  const loadMoreCards = useCallback((): void => {
    setGridPage(current => {
      const count = current.key === gridKey ? current.count : GRID_PAGE_SIZE
      if (count >= filtered.length) return current
      return { key: gridKey, count: Math.min(filtered.length, count + GRID_PAGE_SIZE) }
    })
  }, [filtered.length, gridKey])
  const bodyRef = useRef<HTMLDivElement>(null)
  // A new source/filter/search starts at the top of the list.
  useEffect(() => {
    if (bodyRef.current !== null) bodyRef.current.scrollTop = 0
  }, [gridKey])
  const onBodyScroll = (): void => {
    if (!hasMoreCards) return
    const element = bodyRef.current
    if (element === null) return
    if (element.scrollHeight - element.scrollTop - element.clientHeight <= 480) loadMoreCards()
  }

  // Isolate the drawer from the canvas shortcuts; Escape returns from details first.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopImmediatePropagation()
        if (selected !== null) setSelected(null)
        else onClose()
      } else if (event.key === 'Tab') {
        const container = selected !== null ? detailRef.current : shellRef.current
        const items = [...(container?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]') ?? [])].filter(item => !item.hidden)
        const first = items[0], last = items[items.length - 1]
        if (event.shiftKey && (document.activeElement === first || document.activeElement === container)) { event.preventDefault(); last?.focus() }
        else if (!event.shiftKey && (document.activeElement === last || document.activeElement === container)) { event.preventDefault(); first?.focus() }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [selected, onClose])

  const refresh = async (): Promise<void> => {
    const source = TEMPLATE_SOURCES.find(candidate => candidate.id === activeSource)
    if (refreshing || source?.refreshable === false) return
    setRefreshing(true)
    setNotice(null)
    try {
      const result = await api.templatesRefresh(activeSource, activeSource === 'civitai' ? civitaiPeriod : undefined)
      const reloaded = await api.templatesList(activeSource)
      setLists(current => ({ ...current, [activeSource]: reloaded }))
      if (activeSource === 'civitai') {
        if (isCivitaiPeriod(result.period)) setCivitaiPeriod(result.period)
        setNotice(tt(result.exhausted === true ? 'templates.civitai.refreshedEnd' : 'templates.civitai.refreshed', {
          total: result.total,
          added: result.added ?? 0,
        }))
      } else {
        setNotice(tt('templates.refreshed', { count: result.total }))
      }
    } catch (caught) {
      setNotice(tt('templates.refreshFailed', { error: errorMessage(caught) }))
    } finally {
      setRefreshing(false)
    }
  }

  /** Change the Civitai time window and pull its first page right away. */
  const changeCivitaiPeriod = async (period: CivitaiPeriod): Promise<void> => {
    if (refreshing || period === civitaiPeriod) return
    const previous = civitaiPeriod
    setCivitaiPeriod(period)
    setRefreshing(true)
    setNotice(null)
    try {
      const result = await api.templatesRefresh('civitai', period)
      const reloaded = await api.templatesList('civitai')
      setLists(current => ({ ...current, civitai: reloaded }))
      if (isCivitaiPeriod(result.period)) setCivitaiPeriod(result.period)
      setNotice(tt(result.exhausted === true ? 'templates.civitai.refreshedEnd' : 'templates.civitai.refreshed', {
        total: result.total,
        added: result.added ?? 0,
      }))
    } catch (caught) {
      // The pull failed: keep the old list and put the selector back so the
      // next click retries the window the user actually asked for.
      setCivitaiPeriod(previous)
      setNotice(tt('templates.refreshFailed', { error: errorMessage(caught) }))
    } finally {
      setRefreshing(false)
    }
  }

  // Every response replaces the whole list. Queue clicks behind the initial
  // read and toggle from the last confirmed state, not a stale render.
  /** Star / unstar one template, preserving its owning source. */
  const toggleFavorite = useCallback((sourceId: string, item: TemplateCase): void => {
    const key = favoriteKeyOf(sourceId, item)
    setFavoriteError(null)
    favoriteQueue.current = favoriteQueue.current.then(async current => {
      const remove = current.some(entry => entry.key === key)
      try {
        const next = remove ? await api.favoritesRemove(key) : await api.favoritesAdd(sourceId, item)
        setFavorites(next)
        return next
      } catch (caught) {
        const action = tt(remove ? 'templates.favoriteRemove' : 'templates.favoriteAdd')
        setFavoriteError(`${action}: ${item.title} — ${errorMessage(caught)}`)
        return current
      }
    })
  }, [api])

  /** Open one card's detail view (stable so memoized cards skip re-renders). */
  const openCard = useCallback((sourceId: string, item: TemplateCase): void => {
    setSelected({ sourceId, item })
    setCopied(false)
  }, [])

  /** Mirror every reference image of the active source through the host cache. */
  const cacheAllImages = async (): Promise<void> => {
    if (cacheAll.running || list === undefined) return
    const files = [...new Set(list.cases.map(item => item.image).filter(name => name !== ''))]
    setCacheAll({ running: true, done: 0, total: files.length })
    let index = 0
    const worker = async (): Promise<void> => {
      while (index < files.length) {
        const file = files[index]!
        index += 1
        try {
          await fetch(`${TEMPLATES_API.image}/${encodeURIComponent(activeSource)}/${encodeURIComponent(file)}`)
        } catch { /* individual failures are retried on the next run */ }
        setCacheAll(current => ({ ...current, done: current.done + 1 }))
      }
    }
    await Promise.all(Array.from({ length: CACHE_ALL_CONCURRENCY }, () => worker()))
    setCacheAll({ running: false, done: files.length, total: files.length })
  }

  const copyPrompt = async (text: string): Promise<void> => {
    try {
      if (navigator.clipboard?.writeText !== undefined) {
        await navigator.clipboard.writeText(text)
      } else {
        const textarea = document.createElement('textarea')
        textarea.value = text
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        textarea.select()
        const copiedOk = document.execCommand('copy')
        textarea.remove()
        if (!copiedOk) throw new Error('copy failed')
      }
      setCopied(true)
      window.setTimeout(() => { setCopied(false) }, 1800)
    } catch {
      setCopied(false)
    }
  }

  const renderCard = ({ sourceId, item }: TemplateEntry): React.JSX.Element => {
    const key = favoriteKeyOf(sourceId, item)
    return <TemplateCard
      key={key}
      api={api}
      sourceId={sourceId}
      item={item}
      active={favKeys.has(key)}
      lang={lang}
      onOpen={openCard}
      onToggleFavorite={toggleFavorite}
    />
  }

  const applySelected = (mode: TemplateApplyMode = 'replace'): void => {
    if (selected === null) return
    // Prompt-less cards are read-only: never hand their placeholder to the prompt box.
    if (isPromptlessTemplate(selected.item)) return
    const prompt = selected.item.prompt
    setRecents(rememberTemplate(selected, recents))
    const applied = selected
    setSelected(null)
    onUse(prompt, props.appendOnly ? 'append' : mode, applied)
    onClose()
  }

  const originLabel = list === undefined ? '' : tt(list.origin === 'refreshed' ? 'templates.origin.refreshed' : 'templates.origin.bundled')
  const civitaiNotPulled = activeSource === 'civitai' && list !== undefined && list.cases.length === 0
  const activeMeta = TEMPLATE_SOURCES.find(source => source.id === activeSource)!

  return createPortal(
    <div ref={overlayRef} className={css.overlay} style={bounds} data-template-drawer="" data-imagegen-private={props.privacyMode ? 'true' : undefined} role="dialog" aria-modal="true" aria-label={tt('templates.title')} onClick={onClose} onKeyDown={event => event.stopPropagation()} onKeyUp={event => event.stopPropagation()} onPaste={event => event.stopPropagation()} onPointerDown={event => event.stopPropagation()} onWheel={event => event.stopPropagation()}>
      <section ref={shellRef} className={css.shell} data-fullscreen={fullscreen ? '' : undefined} data-resizing={resizing ? '' : undefined} style={{ width: fullscreen ? '100%' : `${widthRatio * 100}%` }} onClick={(event) => { event.stopPropagation() }}>
        {!fullscreen ? <div className={css.resizeHandle} role="separator" aria-label={tt('templates.resize')} aria-orientation="vertical" aria-valuemin={55} aria-valuemax={100} aria-valuenow={Math.round(widthRatio * 100)} tabIndex={0}
          onPointerDown={event => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture?.(event.pointerId); setResizing(true) }}
          onPointerMove={event => { if (!resizing) return; const rect = overlayRef.current?.getBoundingClientRect(); if (rect && rect.width > 0) changeWidth((rect.right - event.clientX) / rect.width) }}
          onPointerUp={() => setResizing(false)} onPointerCancel={() => setResizing(false)} onLostPointerCapture={() => setResizing(false)}
          onKeyDown={event => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); changeWidth(widthRatio + (event.key === 'ArrowLeft' ? 0.05 : -0.05)) } }}
        /> : null}
        <header className={css.header}>
          <span className={css.heading}>
            <h3 className={css.title}>{tt('templates.title')}</h3>
            {specialView ? (
              <span className={css.meta}>{tt(recentView ? 'templates.recentsCount' : 'templates.favoritesCount', { count: recentView ? recents.length : favorites.length })}</span>
            ) : list !== undefined ? (
              <span className={css.meta}>{tt('templates.meta', { count: visibleItems.length, origin: searchAll ? tt('templates.allSources') : civitaiNotPulled ? tt('templates.civitai.notPulled') : originLabel })}</span>
            ) : null}
          </span>
          <span className={css.headerActions}>
            <button type="button" className={css.close} aria-label={tt(fullscreen ? 'templates.restore' : 'templates.fullscreen')} title={tt(fullscreen ? 'templates.restore' : 'templates.fullscreen')} onClick={() => setFullscreen(value => !value)}>{fullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
            {activeMeta.refreshable === false ? null : (
              <Button variant="outline" size="sm" disabled={refreshing || cacheAll.running || specialView || searchAll} onClick={() => { void refresh() }}>
                {refreshing ? tt('templates.refreshing') : tt('templates.refresh')}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={specialView || searchAll || list === undefined || cacheAll.running}
              title={tt('templates.cacheAllHint')}
              onClick={() => { void cacheAllImages() }}
            >
              {cacheAll.running
                ? tt('templates.caching', { done: cacheAll.done, total: cacheAll.total })
                : cacheAll.total > 0 && cacheAll.done === cacheAll.total
                  ? tt('templates.cached')
                  : tt('templates.cacheAll')}
            </Button>
            <button type="button" className={css.close} aria-label={tt('templates.close')} title={tt('templates.close')} onClick={onClose}>
              <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>
            </button>
          </span>
        </header>

        <div className={css.sourceTabs} role="tablist" aria-label={tt('templates.sources')}>
          {TEMPLATE_SOURCES.map(source => (
            <button
              key={source.id}
              type="button"
              role="tab"
              aria-selected={!specialView && !searchAll && source.id === activeSource}
              className={css.sourceTab}
              data-active={!specialView && !searchAll && source.id === activeSource ? '' : undefined}
              title={source.description}
              onClick={() => { switchSource(source.id) }}
            >
              {source.label}
              {lists[source.id] !== undefined ? <span className={css.sourceTabCount}>{lists[source.id]!.total}</span> : null}
            </button>
          ))}
        </div>
        <div className={css.viewTabs} role="tablist" aria-label={tt('templates.views')}>
          <button type="button" role="tab" aria-selected={!specialView} data-active={!specialView ? '' : undefined} className={css.viewTab} onClick={() => { setFavoritesView(false); setRecentView(false); setCategory(''); setSelected(null) }}>{tt('templates.browse')}</button>
          <button type="button" role="tab" aria-selected={favoritesView} data-active={favoritesView ? '' : undefined} className={css.viewTab} title={tt('templates.favoritesHint')} onClick={() => { setFavoritesView(true); setRecentView(false); setCategory(''); setSelected(null); setNotice(null) }}>★ {tt('templates.favorites')}{favorites.length > 0 ? ` ${favorites.length}` : ''}</button>
          <button type="button" role="tab" aria-selected={recentView} data-active={recentView ? '' : undefined} className={css.viewTab} onClick={() => { setRecentView(true); setFavoritesView(false); setCategory(''); setSelected(null); setNotice(null) }}>{tt('templates.recents')}</button>
        </div>

        <div className={css.toolbar}>
          <div className={css.searchRow}>
          <input
            ref={searchRef}
            type="search"
            aria-label={tt('templates.search')}
            className={css.search}
            placeholder={tt('templates.search')}
            value={query}
            onChange={(event) => { setQuery(event.target.value) }}
          />
          {!specialView ? <select className={css.searchScope} aria-label={tt('templates.searchScope')} value={searchAll ? 'all' : 'current'} onChange={event => { setSearchAll(event.target.value === 'all'); setCategory('') }}><option value="current">{tt('templates.currentSource')}</option><option value="all">{tt('templates.allSources')}</option></select> : null}
          {!specialView && activeSource === 'civitai' && !searchAll ? (
            <select
              className={css.searchScope}
              data-civitai-period=""
              aria-label={tt('templates.civitai.period')}
              title={tt('templates.civitai.periodHint')}
              value={civitaiPeriod}
              disabled={refreshing}
              onChange={event => { const next = event.target.value; if (isCivitaiPeriod(next)) void changeCivitaiPeriod(next) }}
            >
              {CIVITAI_PERIODS.map(period => (
                <option key={period} value={period}>{tt(`templates.civitai.period.${period}` as never)}</option>
              ))}
            </select>
          ) : null}
          {!specialView && (activeSource === 'civitai' || searchAll) ? (
            <select
              className={css.searchScope}
              data-civitai-level=""
              aria-label={tt('templates.civitai.level')}
              title={tt('templates.civitai.levelHint')}
              value={civitaiFilter}
              onChange={event => { setCivitaiFilter(event.target.value); setCategory('') }}
            >
              {CIVITAI_FILTERS.map(entry => (
                <option key={entry.id} value={entry.id}>{tt(`templates.civitai.filter.${entry.id}` as never)}</option>
              ))}
            </select>
          ) : null}
          </div>
          {!specialView && activeSource === 'civitai' && !searchAll ? (
            <label className={css.promptlessToggle} title={tt('templates.civitai.includePromptlessHint')}>
              <input
                type="checkbox"
                data-civitai-promptless=""
                checked={includePromptless}
                onChange={event => { setIncludePromptless(event.target.checked); setCategory('') }}
              />
              <span>{tt('templates.civitai.includePromptless', { count: promptlessCount })}</span>
            </label>
          ) : null}
          <div className={css.categoryRow}>
            <button
              type="button"
              className={css.categoryPill}
              data-active={category === '' ? '' : undefined}
              onClick={() => { setCategory('') }}
            >
              {tt('templates.all')}{visibleItems.length > 0 ? ` ${visibleItems.length}` : ''}
            </button>
            {categories.map(entry => (
              <button
                key={entry.key}
                type="button"
                className={css.categoryPill}
                data-active={category === entry.key ? '' : undefined}
                onClick={() => { setCategory(entry.key) }}
              >
                {entry.label} {entry.count}
              </button>
            ))}
          </div>
        </div>

        {notice !== null ? <div className={css.notice} role="status">{notice}</div> : null}
        {selected === null && favoriteError !== null ? <div className={css.partialError} role="alert">{favoriteError}</div> : null}

        <div className={css.body} ref={bodyRef} onScroll={onBodyScroll}>
          {loading && visibleItems.length === 0 ? (
            <div className={css.state} role="status">
              <span className={css.spinner} />
              <span>{tt('templates.loading')}</span>
            </div>
          ) : null}

          {!specialView && loadError !== null ? (
            <div className={filtered.length > 0 ? css.partialError : css.state} role="alert">
              <span>{tt('templates.loadFailed', { error: loadError })}</span>
              <Button variant="outline" size="sm" onClick={() => { sourceIds.filter(id => loadErrors[id]).forEach(id => loadSource(id, true)) }}>
                {tt('templates.retry')}
              </Button>
            </div>
          ) : null}

          {specialView && filtered.length === 0 ? (
            <div className={css.state}>{tt(deferredQuery.trim() !== '' || category !== '' ? 'templates.empty' : recentView ? 'templates.recentsEmpty' : 'templates.favoritesEmpty')}</div>
          ) : null}

          {!specialView && !loading && loadError === null && filtered.length === 0 ? (
            <div className={css.state} data-civitai-empty={civitaiNotPulled ? '' : undefined}>
              {civitaiNotPulled && !searchAll && deferredQuery.trim() === '' && category === '' ? (
                <>
                  <span>{tt('templates.civitai.empty')}</span>
                  <Button variant="outline" size="sm" disabled={refreshing} onClick={() => { void refresh() }}>
                    {refreshing ? tt('templates.refreshing') : tt('templates.civitai.pullFirst')}
                  </Button>
                </>
              ) : (
                tt('templates.empty')
              )}
            </div>
          ) : null}

          {favoritesView && filtered.length > 0 ? (
            <div className={css.favoriteGroups}>
              {TEMPLATE_SOURCES.map(source => {
                const group = filtered.filter(entry => entry.sourceId === source.id)
                if (group.length === 0) return null
                return <section key={source.id} className={css.favoriteGroup}>
                  <div className={css.favoriteGroupHead}>
                    <span className={css.favoriteGroupTitle}>{source.label}</span>
                    <span className={css.favoriteGroupCount}>{group.length}</span>
                  </div>
                  <div className={css.grid}>{group.map(renderCard)}</div>
                </section>
              })}
            </div>
          ) : null}

          {!favoritesView && filtered.length > 0 ? (
            <>
              <div className={css.grid}>{pagedFiltered.map(renderCard)}</div>
              {hasMoreCards ? (
                <div className={css.moreRow}>
                  <Button variant="outline" size="sm" onClick={loadMoreCards}>
                    {tt('templates.loadMore', { count: filtered.length - pagedFiltered.length })}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>

        <footer className={css.footer}>
          <span className={css.attribution}>{tt('templates.attribution')}</span>
          {!specialView && !searchAll ? <a className={css.sourceLink} href={activeMeta.homepage} target="_blank" rel="noreferrer">
            {tt('templates.source', { label: activeMeta.label })}
          </a> : null}
        </footer>
      </section>

      {selected !== null ? (
        <div className={css.detailOverlay} onClick={() => { setSelected(null) }}>
          <section ref={detailRef} className={css.detail} tabIndex={-1} role="dialog" aria-modal="true" aria-label={selected.item.title} data-template-detail="" onClick={(event) => { event.stopPropagation() }}>
            <div className={css.detailMedia}>
              {selected.item.image !== '' ? (
                <img className={css.detailImage} src={imageUrlOf(selected.sourceId, selected.item)} alt={selected.item.title} />
              ) : (
                <span className={css.thumbPlaceholder} aria-hidden="true" />
              )}
            </div>
            <div className={css.detailInfo}>
              <h4 className={css.detailTitle}>{selected.item.title}</h4>
              <div className={css.detailMeta}>
                <span className={css.cardCategory}>{selected.item.categoryZh || selected.item.category}</span>
                {selected.item.sourceUrl !== '' ? (
                  <a className={css.detailLink} href={selected.item.sourceUrl} target="_blank" rel="noreferrer">{selected.item.sourceLabel || selected.item.sourceUrl}</a>
                ) : null}
                {selected.item.githubUrl !== '' ? (
                  <a className={css.detailLink} href={selected.item.githubUrl} target="_blank" rel="noreferrer">GitHub</a>
                ) : null}
              </div>
              {props.appendOnly ? <p className={css.applyHint}>{tt('templates.ecommerceHint')}</p> : null}
              {isPromptlessTemplate(selected.item) ? (
                <>
                  <p className={css.promptlessNote} data-promptless-note="">{tt('templates.civitai.noPromptHint')}</p>
                  {favoriteError !== null ? <div className={css.partialError} role="alert">{favoriteError}</div> : null}
                  <div className={css.detailActions}>
                    <Button
                      variant="outline"
                      size="md"
                      onClick={() => { toggleFavorite(selected.sourceId, selected.item) }}
                    >
                      {favKeys.has(favoriteKeyOf(selected.sourceId, selected.item)) ? tt('templates.unfavorite') : tt('templates.favorite')}
                    </Button>
                    <Button variant="outline" size="md" onClick={() => { setSelected(null) }}>
                      {tt('templates.back')}
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <pre className={css.detailPrompt}>{selected.item.prompt}</pre>
                  {favoriteError !== null ? <div className={css.partialError} role="alert">{favoriteError}</div> : null}
                  <div className={css.detailActions}>
                    <Button variant="primary" size="md" onClick={() => applySelected(props.appendOnly ? 'append' : 'replace')}>
                      {tt(props.appendOnly ? 'templates.applyStyle' : props.hasExistingPrompt ? 'templates.replace' : 'templates.use')}
                    </Button>
                    {props.hasExistingPrompt && !props.appendOnly ? <Button variant="outline" size="md" onClick={() => applySelected('append')}>{tt('templates.append')}</Button> : null}
                    <Button variant="outline" size="md" onClick={() => { void copyPrompt(selected.item.prompt) }}>
                      {copied ? tt('templates.copied') : tt('templates.copy')}
                    </Button>
                    <Button
                      variant="outline"
                      size="md"
                      onClick={() => { toggleFavorite(selected.sourceId, selected.item) }}
                    >
                      {favKeys.has(favoriteKeyOf(selected.sourceId, selected.item)) ? tt('templates.unfavorite') : tt('templates.favorite')}
                    </Button>
                    <Button variant="outline" size="md" onClick={() => { setSelected(null) }}>
                      {tt('templates.back')}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </section>
        </div>
      ) : null}
    </div>,
    document.body,
  )
}
