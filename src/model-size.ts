/**
 * Per-model size / quality rules for channels whose wire contract is narrower
 * than the panel's generic vocabulary.
 *
 * ModelScope API-Inference (api-inference.modelscope.ai / .cn) takes a literal
 * `size: "WxH"` string and documents no `quality` / `detail` fields; every
 * model family has its own resolution ceiling. The panel therefore derives the
 * quality options AND the wire size from the selected model instead of sending
 * the OpenAI-compatible `quality: low|medium|high` passthrough.
 *
 * Framework-free and pure so the engine, the settings card and both client
 * surfaces share one source of truth.
 */

import { isModelScopeInference } from './protocol.ts'
import { describeModel } from './model-catalog.ts'

/** Output-resolution tiers the studio understands (auto = let the model decide). */
export type QualityTier = 'auto' | '1k' | '2k' | '4k' | '8k'

/** Panel vocabulary in display order. */
export const QUALITY_TIERS: readonly QualityTier[] = ['auto', '1k', '2k', '4k', '8k']

/** One generation target: the resolved upstream model id and its channel URL. */
export interface ModelQualityTarget {
  /** Upstream model id actually sent to the gateway. */
  id: string
  /** Channel API base URL; empty/unknown falls back to generic behavior. */
  apiUrl?: string
}

/** Edge alignment ModelScope expects for custom sizes. */
const MODELSCOPE_STEP = 16
/** Smallest side accepted by the documented ModelScope ranges. */
const MODELSCOPE_MIN_SIDE = 64
/** Default long-edge ceiling when a model family has no narrower documented cap. */
const MODELSCOPE_DEFAULT_MAX_LONG_EDGE = 2048
/** Long-edge pixel target per tier before clamping to the model ceiling. */
const TIER_LONG_EDGE: Readonly<Record<Exclude<QualityTier, 'auto'>, number>> = {
  '1k': 1024,
  '2k': 2048,
  '4k': 2048,
  '8k': 2048,
}

/**
 * Long-edge ceiling documented for a ModelScope API-Inference image model.
 *
 * Ranges from the public API-Inference parameter table: SD series 64–2048,
 * FLUX 64–1024, Qwen-Image 64–1664, Z-Image-Turbo 512–2048; the Krea-2-Turbo
 * model card documents 1K–2K. Anything unrecognized uses the safe 2048 cap.
 */
export function modelscopeMaxLongEdge(model: string): number {
  const lower = model.trim().toLowerCase()
  const bare = lower.slice(lower.lastIndexOf('/') + 1).replace(/^sensenova:/, '').split(/[:#]/, 1)[0] ?? ''
  if (bare.startsWith('qwen-image')) return 1664
  if (bare.startsWith('flux')) return 1024
  return MODELSCOPE_DEFAULT_MAX_LONG_EDGE
}

/**
 * Quality tiers a ModelScope model can actually honor through `size`.
 * ModelScope has no 4K tier: 1K is the 1024 long edge, 2K the model's ceiling
 * (up to 2048); families capped at 1024 only offer auto / 1K.
 */
export function modelscopeQualityTiers(model: string): readonly QualityTier[] {
  return modelscopeMaxLongEdge(model) > 1024 ? ['auto', '1k', '2k'] : ['auto', '1k']
}

/** Round to a positive multiple of the ModelScope alignment step. */
function alignSide(value: number): number {
  return Math.max(MODELSCOPE_MIN_SIDE, Math.round(value / MODELSCOPE_STEP) * MODELSCOPE_STEP)
}

/**
 * Compute the literal `WxH` size for one ModelScope request.
 *
 * - `auto` ratio + `auto` quality: undefined (the upstream default decides).
 * - `auto` ratio + an explicit tier: a square at that tier's long edge.
 * - an explicit ratio + `auto` quality: the ratio at the 1K long edge.
 * - an explicit ratio + a tier: the ratio at that tier, clamped to the model.
 * - `4k` / `8k` requests clamp to the model's highest supported long edge.
 */
export function modelscopeSizeFor(model: string, ratio: string, quality: string): string | undefined {
  const max = modelscopeMaxLongEdge(model)
  const tier = quality.trim().toLowerCase()
  const hasRatio = ratio.trim() !== '' && ratio.trim() !== 'auto'
  const knownTier = tier === '1k' || tier === '2k' || tier === '4k' || tier === '8k'
  if (!hasRatio && !knownTier) return undefined
  const target = knownTier ? TIER_LONG_EDGE[tier] : TIER_LONG_EDGE['1k']
  const longEdge = Math.min(max, target)
  let rw = 1
  let rh = 1
  if (hasRatio) {
    const parts = ratio.split(':').map(Number)
    if (parts.length === 2 && parts.every(value => Number.isFinite(value) && value > 0)) {
      rw = parts[0]!
      rh = parts[1]!
    }
  }
  const width = rw >= rh ? longEdge : alignSide(longEdge * rw / rh)
  const height = rw >= rh ? alignSide(longEdge * rh / rw) : longEdge
  return `${Math.min(max, alignSide(width))}x${Math.min(max, alignSide(height))}`
}

/** Quality tiers one target accepts (before intersecting several targets). */
function tiersForTarget(target: ModelQualityTarget): readonly QualityTier[] {
  if (isModelScopeInference(target.apiUrl ?? '')) return modelscopeQualityTiers(target.id)
  // Historical behavior for every other channel: auto/1K/2K/4K for all, and
  // 8K only when the model documents it (Nano Banana 3).
  const supports8k = describeModel(target.id).qualityTiers.includes('8K')
  return QUALITY_TIERS.filter(option => option !== '8k' || supports8k)
}

/**
 * Quality tiers offered for a run: the intersection of every target's allowed
 * tiers. An empty target list keeps the historical auto/1K/2K/4K set.
 */
export function qualityOptionsForModels(targets: readonly ModelQualityTarget[]): readonly QualityTier[] {
  if (targets.length === 0) return QUALITY_TIERS.filter(option => option !== '8k')
  let allowed: Set<QualityTier> | undefined
  for (const target of targets) {
    const tiers = tiersForTarget(target)
    allowed = allowed === undefined ? new Set(tiers) : new Set([...allowed].filter(option => tiers.includes(option)))
  }
  return QUALITY_TIERS.filter(option => allowed?.has(option) === true)
}

/** True when every target talks to ModelScope API-Inference. */
export function isModelScopeRun(targets: readonly ModelQualityTarget[]): boolean {
  return targets.length > 0 && targets.every(target => isModelScopeInference(target.apiUrl ?? ''))
}
