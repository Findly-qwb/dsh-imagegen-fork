/**
 * Host-side store for ModelScope LoRA preview samples (feature B).
 *
 * A preview is generated through the exact same generation runtime as a normal
 * run (so channel keys, retries, diagnostics and ModelScope `loras` payload
 * are identical), but it is cached on disk keyed by channel + upstream model +
 * LoRA selection + prompt so re-opening a card never spends quota twice.
 *
 * Only small JSON metadata and the base64 image are persisted, under the same
 * image data root as history/gallery. Nothing here is exposed to remote hosts.
 */

import { promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { imageDataRoot } from './image-storage-path.ts'
import { detectImageMime } from './image-format.ts'

export interface LoraPreview {
  /** Data URL of the cached sample image (image/png|jpeg|webp). */
  dataUrl: string
  /** ModelScope LoRA repo ids shown on the card. */
  loras: string[]
  /** Prompt used for this sample. */
  prompt: string
  /** Epoch ms when the sample was generated. */
  createdAt: number
}

type StoredPreviews = Record<string, LoraPreview>

const MAX_CACHED_PREVIEWS = 40
const MAX_DATA_URL_BYTES = 2 * 1024 * 1024

function fileOf(root: string): string {
  return path.join(root, 'lora-previews.json')
}

export function loraPreviewKey(channelId: string, upstream: string, loras: readonly { id: string, weight: number }[], prompt: string): string {
  const canonical = [channelId.trim(), upstream.trim(), [...loras].sort((a, b) => a.id.localeCompare(b.id)).map(item => `${item.id}:${item.weight}`).join(','), prompt.trim()].join('\u0000')
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32)
}

async function readAll(root: string): Promise<StoredPreviews> {
  try {
    const raw = await fs.readFile(fileOf(root), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as StoredPreviews
  } catch {
    return {}
  }
}

async function writeAll(root: string, entries: StoredPreviews): Promise<void> {
  await fs.mkdir(root, { recursive: true })
  const target = fileOf(root)
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(temp, JSON.stringify(entries), 'utf8')
  await fs.rename(temp, target)
}

function isPreview(value: unknown): value is LoraPreview {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return typeof record.createdAt === 'number'
    && typeof record.prompt === 'string'
    && Array.isArray(record.loras) && record.loras.every(id => typeof id === 'string')
    && typeof record.dataUrl === 'string'
    && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/su.test(record.dataUrl)
    && record.dataUrl.length <= MAX_DATA_URL_BYTES
}

/** Look up a cached sample; stale or malformed entries are ignored. */
export async function readLoraPreview(key: string, root = imageDataRoot()): Promise<LoraPreview | undefined> {
  const entries = await readAll(root)
  const value = entries[key]
  return isPreview(value) ? value : undefined
}

/** Cache one generated sample, evicting the oldest entries beyond the budget. */
export async function saveLoraPreview(key: string, preview: LoraPreview, root = imageDataRoot()): Promise<void> {
  if (!isPreview(preview)) return
  const entries = await readAll(root)
  entries[key] = preview
  const keys = Object.keys(entries).sort((a, b) => (entries[b]?.createdAt ?? 0) - (entries[a]?.createdAt ?? 0))
  for (const stale of keys.slice(MAX_CACHED_PREVIEWS)) delete entries[stale]
  await writeAll(root, entries)
}

/** Build a data URL from a generated base64 image, or undefined on bad bytes. */
export function previewDataUrl(b64: string): string | undefined {
  const bytes = Buffer.from(b64, 'base64')
  const mime = detectImageMime(bytes)
  return mime === undefined ? undefined : `data:${mime};base64,${b64}`
}
