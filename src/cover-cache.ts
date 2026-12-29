/**
 * Disk-backed cache for ModelScope LoRA cover images proxied through the host.
 *
 * The official gallery serves full-size originals (~1 MB each); re-fetching
 * them every time the picker opens is slow. Cache validated cover bytes under
 * the plugin's image data root with a size cap and LRU eviction so reopening
 * the gallery (or restarting the app) serves covers from local disk.
 *
 * Only resources.modelscope.cn/ai `/cover-images/*` URLs are accepted.
 */

import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { imageDataRoot } from './image-storage-path.ts'

export interface CachedCover {
  mime: string
  bytes: Buffer
}

const MAX_TOTAL_BYTES = 120 * 1024 * 1024
const MAX_ENTRY_BYTES = 10 * 1024 * 1024
const memory = new Map<string, CachedCover>()
let memoryBytes = 0
const MEMORY_LIMIT = 48 * 1024 * 1024

/** Whether a URL points at a ModelScope cover image on an allowed host. */
export function isAllowedCoverUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    const host = parsed.hostname.toLowerCase()
    return parsed.protocol === 'https:'
      && (host === 'resources.modelscope.cn' || host === 'resources.modelscope.ai')
      && parsed.pathname.startsWith('/cover-images/')
  } catch {
    return false
  }
}

function keyOf(url: string): string {
  return createHash('sha1').update(url).digest('hex')
}

function coversDir(): string {
  return path.join(imageDataRoot(), 'lora-covers')
}

function metaFile(): string {
  return path.join(coversDir(), 'meta.json')
}

type CoverMeta = Record<string, { mime: string; size: number; at: number }>

async function readMeta(): Promise<CoverMeta> {
  try {
    const parsed = JSON.parse(await fs.readFile(metaFile(), 'utf8')) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as CoverMeta : {}
  } catch {
    return {}
  }
}

function putMemory(key: string, cover: CachedCover): void {
  const existing = memory.get(key)
  if (existing !== undefined) memoryBytes -= existing.bytes.length
  memory.set(key, cover)
  memoryBytes += cover.bytes.length
  while (memoryBytes > MEMORY_LIMIT && memory.size > 1) {
    const oldest = memory.keys().next().value as string | undefined
    if (oldest === undefined) break
    const removed = memory.get(oldest)
    if (removed !== undefined) memoryBytes -= removed.bytes.length
    memory.delete(oldest)
  }
}

async function evictToBudget(keepKey: string, incomingSize: number): Promise<CoverMeta> {
  const meta = await readMeta()
  let total = Object.values(meta).reduce((sum, entry) => sum + (Number.isFinite(entry.size) ? entry.size : 0), 0)
  const ordered = Object.entries(meta).sort((a, b) => a[1].at - b[1].at)
  for (const [key, entry] of ordered) {
    if (total + incomingSize <= MAX_TOTAL_BYTES) break
    if (key === keepKey) continue
    total -= entry.size
    delete meta[key]
    await fs.rm(path.join(coversDir(), `${key}.bin`), { force: true }).catch(() => {})
  }
  return meta
}

/** Return a cached cover (memory → disk), or undefined on a miss. */
export async function readCachedCover(url: string): Promise<CachedCover | undefined> {
  if (!isAllowedCoverUrl(url)) return undefined
  const key = keyOf(url)
  const hot = memory.get(key)
  if (hot !== undefined) { putMemory(key, hot); return hot }
  try {
    const meta = await readMeta()
    const entry = meta[key]
    if (entry === undefined) return undefined
    const bytes = await fs.readFile(path.join(coversDir(), `${key}.bin`))
    if (bytes.length === 0 || bytes.length !== entry.size) return undefined
    const cover = { mime: entry.mime, bytes }
    putMemory(key, cover)
    return cover
  } catch {
    return undefined
  }
}

/**
 * Serialize meta.json mutations. Many covers download at once when the gallery
 * opens; without a queue each save would read-modify-write the same meta and
 * the last writer would drop entries written by the others (leaving orphan
 * `.bin` files that are never evicted).
 */
let metaChain: Promise<void> = Promise.resolve()

/** Persist one validated cover for future gallery opens. */
export async function saveCachedCover(url: string, mime: string, bytes: Buffer): Promise<void> {
  if (!isAllowedCoverUrl(url) || bytes.length === 0 || bytes.length > MAX_ENTRY_BYTES) return
  const key = keyOf(url)
  putMemory(key, { mime, bytes })
  const run = metaChain.then(async () => {
    try {
      const dir = coversDir()
      await fs.mkdir(dir, { recursive: true })
      const meta = await evictToBudget(key, bytes.length)
      const target = path.join(dir, `${key}.bin`)
      const temp = `${target}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(temp, bytes)
      await fs.rename(temp, target)
      meta[key] = { mime, size: bytes.length, at: Date.now() }
      const metaTemp = `${metaFile()}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(metaTemp, JSON.stringify(meta), 'utf8')
      await fs.rename(metaTemp, metaFile())
    } catch {
      // Cache failures are non-fatal: the image still streams to the browser.
    }
  })
  // Keep the chain alive even if one save rejects.
  metaChain = run.catch(() => {})
  return run
}

/** Test helper: drop in-memory state only (disk cache remains). */
export function clearCoverMemoryCache(): void {
  memory.clear()
  memoryBytes = 0
}
