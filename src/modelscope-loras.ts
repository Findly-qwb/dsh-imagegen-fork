/**
 * ModelScope API-Inference LoRA selection contract.
 *
 * Upstream accepts a `loras` field of the shape:
 *   "<lora-repo-id>"                              (one LoRA, string form)
 *   { "<lora-repo-id1>": 0.6, "<lora-repo-id2>": 0.4 }
 * Up to 6 LoRAs; when multiple are used, all weights must sum to 1.0.
 *
 * The catalog lists LoRA repos verified against ModelScope's public model
 * metadata (AigcType=LoRA, BaseModel=...) for the base models configured on
 * this channel. Each entry records which ModelScope host(s) actually host it
 * (.ai vs .cn) and which base model checkpoint(s) it fits. Users can also
 * paste any custom ModelScope LoRA repo id.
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

/** Base-model family key used to group LoRA suggestions. */
export type ModelScopeLoraBase = 'krea2' | 'qwen21' | 'zimage' | 'minimax-h3'

/** One recommended LoRA entry shown in the picker. */
export interface ModelScopeLoraSuggestion {
  id: string
  label: string
  /** Which ModelScope host(s) actually host this repo. */
  sites: readonly ('ai' | 'cn')[]
  /** Base checkpoint family this LoRA was trained on. */
  base: ModelScopeLoraBase
}

export const MODELSCOPE_LORA_MAX_COUNT = 6
export const MODELSCOPE_LORA_WEIGHT_MIN = 0.001
export const MODELSCOPE_LORA_WEIGHT_MAX = 1
export const MODELSCOPE_LORA_WEIGHT_SUM = 1

/** Repository ids valid for ModelScope: owner/repo with safe path chars. */
const LORA_ID_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * Verified ModelScope LoRAs grouped by base checkpoint (checked via
 * /api/v1/models/<id> on both hosts; AigcType=LoRA, BaseModel matching the
 * base family). Labels use the model cards' Chinese names where given.
 */
export const MODELSCOPE_LORAS: readonly ModelScopeLoraSuggestion[] = [
  // --- Krea-2-Turbo ------------------------------------------------------
  { id: 'mmaastet/krea2-lora', label: 'krea2-lora', sites: ['ai'], base: 'krea2' },
  { id: 'darkenn/NamiT008-Krea2Turbo-v1', label: 'NamiT008-Krea2Turbo-v1', sites: ['ai'], base: 'krea2' },
  { id: 'ErLubu/krea2_model_260916_05', label: 'krea2_model_260916_05', sites: ['ai'], base: 'krea2' },
  { id: 'taeny1314/Krea-2-Turbo-TMH', label: 'Krea-2-Turbo-TMH', sites: ['ai', 'cn'], base: 'krea2' },
  { id: 'jj3550945163/Krea-2-LORA', label: 'krea脸模', sites: ['cn'], base: 'krea2' },
  { id: 'orangeHong/allin-suiyuan1-krea2-turbo', label: '偶映-少女摄影灵感-1', sites: ['cn'], base: 'krea2' },
  { id: 'ymfgz1/ylyz_krea2_lora', label: '叶琳院长', sites: ['cn'], base: 'krea2' },
  { id: 'ymfgz1/ycc_krea2_lora', label: '叶程程', sites: ['cn'], base: 'krea2' },
  { id: 'Janx0731/rtsk-krea2-lora', label: 'rtsk 画风 LoRA', sites: ['cn'], base: 'krea2' },
  { id: 'SDFGJH98/XPG-KREA2-LORA', label: 'XPG-KREA2-LORA', sites: ['cn'], base: 'krea2' },
  { id: 'mowan4444/Krea2-Turbohq', label: 'Krea2-Turbohq', sites: ['cn'], base: 'krea2' },
  { id: 'F16/krea2-turbo-sda', label: 'krea2-turbo-sda', sites: ['cn'], base: 'krea2' },
  // --- Qwen-Image-2.1 ----------------------------------------------------
  { id: 'D3Modelscope/LightMagic-Qwen2.1', label: 'LightMagic-Qwen2.1', sites: ['ai'], base: 'qwen21' },
  { id: 'ErLubu/qi21_model_261005_02', label: 'qi21_model_261005_02', sites: ['ai'], base: 'qwen21' },
  { id: 'Jagerfly/Dreamviz-Qwen2.1', label: 'Dreamviz-Qwen2.1', sites: ['ai'], base: 'qwen21' },
  { id: 'PrunaAI/P-Q-Image-2.1', label: 'P-Q-Image-2.1（加速）', sites: ['ai', 'cn'], base: 'qwen21' },
  // --- Tongyi-MAI/Z-Image-Turbo -----------------------------------------
  { id: 'kompures/t0rque-Z-Image-Turbo', label: 't0rque-Z-Image-Turbo', sites: ['ai'], base: 'zimage' },
  { id: 'laonansheng/zubu-youhua-Z-Image-Turbo-v1.0', label: '足部优化', sites: ['ai', 'cn'], base: 'zimage' },
  { id: 'jonathanfu/Z-Image-Turbo-ART', label: '雯雯的后宫-抽象艺术', sites: ['ai', 'cn'], base: 'zimage' },
  { id: 'laonansheng/meili-girl-Z-Image-Turbo-v1.0', label: '美女生', sites: ['ai', 'cn'], base: 'zimage' },
  { id: 'alphoto/Z-Image-Turbo_xianjing_celestial_Style_LoRA_V1.0', label: '仙境天宫风格', sites: ['cn'], base: 'zimage' },
  // --- MiniMax/MiniMax-H3-Image ------------------------------------------
  { id: 'KookYan/KOOK-Minimax-H3-image-chenxing-AIGC', label: 'KOOK-尘星', sites: ['ai', 'cn'], base: 'minimax-h3' },
  { id: 'mibei0804/MiniMax-H3-Image-Songyu-LoRA', label: '宋玉人物 LoRA', sites: ['cn'], base: 'minimax-h3' },
]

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
 *  models with no verified built-in LoRA catalog yet. */
export function modelScopeLoraBaseOf(model: string): ModelScopeLoraBase | undefined {
  const lower = model.trim().toLowerCase()
  const bare = lower.slice(lower.lastIndexOf('/') + 1).replace(/^sensenova:/, '').split(/[:#]/, 1)[0] ?? ''
  if (/^krea-?2(?:[-_.]|$)/.test(bare)) return 'krea2'
  if (/^qwen-?image-?2(?:\.1)?(?:[-_.]|$)/.test(bare)) return 'qwen21'
  if (/^z-?image(?:[-_.]|$)/.test(bare)) return 'zimage'
  if (/^minimax-?h3(?:[-_.]|$)/.test(bare)) return 'minimax-h3'
  return undefined
}

/** Suggestions matching the current channel's site AND upstream model's base
 *  checkpoint. Unknown base models get an empty suggestion list (custom ids
 *  remain available). */
export function modelScopeLoraSuggestions(apiUrl: string, model?: string): readonly ModelScopeLoraSuggestion[] {
  const site = modelScopeSiteOf(apiUrl)
  if (site === undefined) return []
  const base = model === undefined ? undefined : modelScopeLoraBaseOf(model)
  if (model !== undefined && base === undefined) return []
  return MODELSCOPE_LORAS.filter(item => item.sites.includes(site) && (base === undefined || item.base === base))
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
