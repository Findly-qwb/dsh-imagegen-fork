/**
 * Fetch a ModelScope LoRA model card's public metadata (no API key needed):
 * description, trigger words, stars/downloads, and the canonical model page URL.
 *
 * Bound to the channel's own ModelScope host (.ai / .cn) and to safe owner/repo
 * ids; responses are short-lived cached in memory so hovering a card does not
 * repeatedly hit ModelScope. No credentials are ever sent to this public API.
 */

import { modelScopeSiteOf } from './modelscope-loras.ts'

export interface ModelScopeLoraInfo {
  id: string
  title: string
  description: string
  triggers: string[]
  stars: number
  downloads: number
  url: string
  site: 'ai' | 'cn'
}

const LORA_ID_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const CACHE_TTL_MS = 12 * 60 * 60 * 1000
const CACHE_MAX = 120
const cache = new Map<string, { at: number; value: ModelScopeLoraInfo }>()

/** Strip markup and boilerplate from a model card README. */
function readableDescription(readme: string): string {
  const lines = readme
    .replace(/<[^>]+>/g, ' ')
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#') && !line.startsWith('```') && !/^\[!\[/u.test(line))
    .map(line => line.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim())
    .filter(line => line !== '' && !/^(?:pip install|git clone|model_dir|from |import |torch_dtype|pipe\.|image\.save|snapshot_download)/.test(line))
  const meaningful = lines.filter(line => line.length >= 12)
  return (meaningful.length > 0 ? meaningful : lines).join(' ').replace(/\s+/g, ' ').slice(0, 600)
}

/** Extract documented trigger words / suggested weights from a model card. */
function extractTriggers(readme: string): string[] {
  const results: string[] = []
  const sections = readme.split(/\r?\n/)
  let inTriggerSection = false
  for (const raw of sections) {
    const line = raw.trim()
    if (/^#{1,6}\s*.*(?:触发词|trigger)/i.test(line)) { inTriggerSection = true; continue }
    if (inTriggerSection && /^#{1,6}\s/.test(line)) { inTriggerSection = false; break }
    if (inTriggerSection && line !== '' && !line.startsWith('```') && !/^[-*]\s*$/.test(line) && !/[。！!?？]$/.test(line)) {
      const cleaned = line.replace(/^[-*>\s]+/, '').replace(/[`*]/g, '').trim()
      if (cleaned.length >= 2 && cleaned.length <= 120 && !/^https?:/.test(cleaned)) results.push(cleaned)
    }
    if (results.length >= 3) break
  }
  return [...new Set(results)]
}

/** Fetch public metadata for one ModelScope LoRA repo on the given channel. */
export async function fetchModelScopeLoraInfo(apiUrl: string, id: string): Promise<ModelScopeLoraInfo | undefined> {
  const site = modelScopeSiteOf(apiUrl)
  const trimmed = id.trim()
  if (site === undefined || !LORA_ID_PATTERN.test(trimmed)) return undefined
  const key = `${site}\u0000${trimmed.toLowerCase()}`
  const cached = cache.get(key)
  if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.value
  const host = site === 'cn' ? 'https://modelscope.cn' : 'https://modelscope.ai'
  // A LoRA repo may only be mirrored on one of the two ModelScope sites;
  // fall back to the other host so details work for custom ids too.
  const hosts = site === 'cn' ? [host, 'https://modelscope.ai'] : [host, 'https://modelscope.cn']
  for (const candidate of hosts) {
    try {
      // ModelScope's model path expects a literal owner/repo slash, not %2F.
      const response = await fetch(`${candidate}/api/v1/models/${trimmed}`, {
        headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) continue
      const body = await response.json() as { Data?: Record<string, unknown> }
      const data = body.Data
      if (data === undefined || data === null || data.AigcType !== 'LoRA') continue
      const title = typeof data.ChineseName === 'string' && data.ChineseName.trim() !== ''
        ? data.ChineseName.trim()
        : typeof data.Name === 'string' ? data.Name.trim() : trimmed
      const readme = typeof data.ReadMeContent === 'string' ? data.ReadMeContent : ''
      const info: ModelScopeLoraInfo = {
        id: trimmed,
        title,
        description: readableDescription(readme),
        triggers: extractTriggers(readme),
        stars: typeof data.Stars === 'number' ? data.Stars : 0,
        downloads: typeof data.Downloads === 'number' ? data.Downloads : 0,
        url: `${candidate}/models/${trimmed}`,
        site: candidate === 'https://modelscope.cn' ? 'cn' : 'ai',
      }
      if (cache.size >= CACHE_MAX) {
        const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (oldest !== undefined) cache.delete(oldest[0])
      }
      cache.set(key, { at: Date.now(), value: info })
      return info
    } catch {
      // Try the other host.
    }
  }
  return undefined
}
