/**
 * Host-side cache for small JPEG thumbnails of persisted history/gallery
 * images. Full-resolution originals stay on disk and are only fetched when a
 * result is opened; list views read these bounded files instead of decoding
 * 8K originals into browser memory.
 *
 * Thumbnails are generated in the browser (canvas is already available there)
 * and uploaded once on a cache miss; the host only validates and stores bytes,
 * so no native image library is needed on the DSH server.
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

/** Largest thumbnail the browser may upload; large enough for 512px JPEGs. */
export const THUMBNAIL_MAX_BYTES = 256 * 1024
export const THUMBNAIL_MIME = 'image/jpeg'
/**
 * Edge length of the browser-generated list thumbnails (history sidebar and
 * gallery cards). It is baked into the cached file name, so bumping it
 * invalidates every older (smaller, blurrier) thumbnail at once. Must match
 * the browser's thumbnail generator in ImageGenPanel.tsx.
 */
export const THUMBNAIL_EDGE = 512

/** Exact file-name shape written by the history and gallery stores. */
const STORED_IMAGE_FILE = /^[a-zA-Z0-9][a-zA-Z0-9-]*-[0-9]+\.(png|jpg|jpeg|webp|gif)$/
/** Versioned thumbnail names, plus the legacy unversioned ones (still servable). */
const THUMBNAIL_FILE = /^[a-zA-Z0-9][a-zA-Z0-9-]*-[0-9]+(?:-e[0-9]+)?\.jpg$/

function thumbsDir(root: string): string { return path.join(root, 'thumbs') }

/** Map an original image file name onto its cached JPEG thumbnail name. */
export function thumbnailFileOf(file: string): string | undefined {
  if (!STORED_IMAGE_FILE.test(file)) return undefined
  return `${file.slice(0, file.lastIndexOf('.'))}-e${THUMBNAIL_EDGE}.jpg`
}

/** Legacy (unversioned) thumbnail name, kept readable for old caches. */
function legacyThumbnailFileOf(file: string): string | undefined {
  if (!STORED_IMAGE_FILE.test(file)) return undefined
  return `${file.slice(0, file.lastIndexOf('.'))}.jpg`
}

/** Validate and decode a small browser-generated JPEG thumbnail data URL. */
export function decodeThumbnail(dataUrl: string): Buffer | undefined {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/u.exec(dataUrl.trim())
  if (match === null) return undefined
  const data = Buffer.from(match[1]!, 'base64')
  if (data.length === 0 || data.length > THUMBNAIL_MAX_BYTES) return undefined
  if (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) return undefined
  return data
}

/** Persist one thumbnail; returns its stored file name or undefined if invalid. */
export async function writeThumbnail(root: string, file: string, dataUrl: string): Promise<string | undefined> {
  const thumb = thumbnailFileOf(file)
  if (thumb === undefined) return undefined
  const data = decodeThumbnail(dataUrl)
  if (data === undefined) return undefined
  const dir = thumbsDir(root)
  await fs.mkdir(dir, { recursive: true })
  const target = path.join(dir, thumb)
  const tmp = `${target}.tmp-${process.pid}`
  try {
    await fs.writeFile(tmp, data)
    await fs.rename(tmp, target)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
  return thumb
}

/** Read a cached thumbnail by its validated file name (never falls back to the original). */
export async function readThumbnail(root: string, file: string): Promise<Buffer | undefined> {
  if (!THUMBNAIL_FILE.test(file)) return undefined
  try {
    return await fs.readFile(path.join(thumbsDir(root), file))
  } catch {
    return undefined
  }
}

/** Remove one entry image's cached thumbnail (best effort). */
export async function removeThumbnail(root: string, file: string): Promise<void> {
  const names = [thumbnailFileOf(file), legacyThumbnailFileOf(file)]
  for (const name of names) {
    if (name !== undefined) await fs.rm(path.join(thumbsDir(root), name), { force: true }).catch(() => {})
  }
}

/** Remove every cached thumbnail (used when the owning store is cleared). */
export async function clearThumbnails(root: string): Promise<void> {
  await fs.rm(thumbsDir(root), { recursive: true, force: true }).catch(() => {})
}
