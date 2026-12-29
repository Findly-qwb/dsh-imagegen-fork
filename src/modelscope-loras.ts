/**
 * ModelScope API-Inference LoRA selection contract.
 *
 * Upstream accepts a `loras` field of the shape:
 *   "<lora-repo-id>"                              (one LoRA, string form)
 *   { "<lora-repo-id1>": 0.6, "<lora-repo-id2>": 0.4 }
 * Up to 6 LoRAs; when multiple are used, all weights must sum to 1.0.
 *
 * The picker's catalog is fetched live from each ModelScope site's directory
 * API (see `modelscope-lora-catalog.ts`); this module only holds the shared
 * base-model family keys, selection validation and wire payload conversion.
 *
 * Framework-free so engine, routes and client share one validator.
 */

import { isModelScopeInference } from './protocol.ts'

/** One selected LoRA: ModelScope repo id plus a 0..1 weight. */
export interface ModelScopeLora {
  /** `owner/repo` LoRA id on ModelScope. */
  id: string
  /** Weight coefficient; sum of all selected weights must equal 1.0. */
  weight: number
}

/** Base-model family key used to pick the right directory family. */
export type ModelScopeLoraBase = 'krea2' | 'qwen21' | 'zimage' | 'minimax-h3' | 'moss'

export const MODELSCOPE_LORA_MAX_COUNT = 6
export const MODELSCOPE_LORA_WEIGHT_MIN = 0.001
export const MODELSCOPE_LORA_WEIGHT_MAX = 1
export const MODELSCOPE_LORA_WEIGHT_SUM = 1

/** Repository ids valid for ModelScope: owner/repo with safe path chars. */
const LORA_ID_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** Whether a string is a syntactically valid ModelScope `owner/repo` LoRA id. */
export function isValidModelScopeLoraId(id: string): boolean {
  return LORA_ID_PATTERN.test(id.trim())
}

/** Which ModelScope site a channel URL points to ('ai' | 'cn' | undefined). */
export function modelScopeSiteOf(apiUrl: string): 'ai' | 'cn' | undefined {
  if (!isModelScopeInference(apiUrl)) return undefined
  try {
    const host = new URL(apiUrl).hostname.toLowerCase()
    return host.endsWith('.cn') ? 'cn' : 'ai'
  } catch {
    return undefined
  }
}

/** Resolve the base-model family of one upstream model id; undefined for
 *  models outside the directory families the picker can browse. */
export function modelScopeLoraBaseOf(model: string): ModelScopeLoraBase | undefined {
  const lower = model.trim().toLowerCase()
  const bare = lower.slice(lower.lastIndexOf('/') + 1).replace(/^sensenova:/, '').split(/[:#]/, 1)[0] ?? ''
  if (/^krea-?2(?:[-_.]|$)/.test(bare)) return 'krea2'
  if (/^qwen-?image-?2(?:\.1)?(?:[-_.]|$)/.test(bare)) return 'qwen21'
  if (/^z-?image(?:[-_.]|$)/.test(bare)) return 'zimage'
  if (/^minimax-?h3(?:[-_.]|$)/.test(bare)) return 'minimax-h3'
  // openmoss/MOSS-Image-SFT (and MOSS-Image variants) share the MOSS_IMAGE_SFT directory family.
  if (/^moss[-_.]?image(?:[-_.]|$)/.test(bare)) return 'moss'
  return undefined
}

function isFiniteInRange(value: number, min: number, max: number): boolean {
  return Number.isFinite(value) && value >= min && value <= max
}

/** Validate individual LoRA entries (id, weight, count, uniqueness) without
 *  requiring the multi-LoRA sum=1.0 invariant. Used while the user is editing
 *  weights so an intermediate value does not wipe the whole selection. */
export function normalizeModelScopeLoraItems(value: unknown): ModelScopeLora[] {
  if (!Array.isArray(value)) return []
  const result: ModelScopeLora[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return []
    const record = item as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    const weight = typeof record.weight === 'number' ? record.weight : Number(record.weight)
    if (!LORA_ID_PATTERN.test(id) || !isFiniteInRange(weight, MODELSCOPE_LORA_WEIGHT_MIN, MODELSCOPE_LORA_WEIGHT_MAX)) return []
    if (seen.has(id)) return []
    seen.add(id)
    result.push({ id, weight: Math.round(weight * 1000) / 1000 })
  }
  return result.length > MODELSCOPE_LORA_MAX_COUNT ? [] : result
}

/** Parse and validate a complete selection before it reaches the engine or storage. */
export function normalizeModelScopeLoras(value: unknown): ModelScopeLora[] {
  const result = normalizeModelScopeLoraItems(value)
  if (result.length === 0) return []
  if (result.length > 1 && Math.abs(result.reduce((sum, item) => sum + item.weight, 0) - MODELSCOPE_LORA_WEIGHT_SUM) > 0.001) return []
  return result
}

/**
 * Convert a validated selection into the upstream `loras` field.
 * A single LoRA uses the documented string form; multiple use a weight map.
 */
export function modelScopeLoraPayload(loras: readonly ModelScopeLora[]): string | Record<string, number> | undefined {
  const clean = normalizeModelScopeLoras(loras)
  if (clean.length === 0) return undefined
  if (clean.length === 1) {
    // One LoRA: string form lets ModelScope apply its native default strength
    // (equivalent to weight 1.0); an explicit weight is sent as a map.
    return clean[0]!.weight === 1 ? clean[0]!.id : { [clean[0]!.id]: clean[0]!.weight }
  }
  const payload: Record<string, number> = {}
  for (const item of clean) payload[item.id] = item.weight
  return payload
}
