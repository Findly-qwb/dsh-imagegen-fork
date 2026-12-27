import assert from 'node:assert/strict'
import test from 'node:test'
import { generateImage } from '../src/engine.ts'
import {
  MODELSCOPE_LORA_MAX_COUNT,
  modelScopeLoraPayload,
  modelScopeLoraSuggestions,
  normalizeModelScopeLoras,
} from '../src/modelscope-loras.ts'

const upstream = { apiUrl: 'https://api-inference.modelscope.ai', apiKey: 'test-key' }
const model = 'krea-community/Krea-2-Turbo'

function captureRequests(t) {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url: String(url), body: init.body === undefined ? undefined : JSON.parse(init.body) })
    if (String(url).includes('/images/generations')) return Response.json({ task_id: 't' })
    // Return a terminal poll failure so the engine stops without retry delays.
    return Response.json({ task_status: 'FAILED', errors: { message: 'probe-stop' } })
  })
  return calls
}

test('ModelScope LoRA suggestions are scoped by site and base model', () => {
  const ai = modelScopeLoraSuggestions('https://api-inference.modelscope.ai', 'krea-community/Krea-2-Turbo')
  const cn = modelScopeLoraSuggestions('https://api-inference.modelscope.cn', 'krea-community/Krea-2-Turbo')
  const other = modelScopeLoraSuggestions('https://api.openai.com/v1', 'krea-community/Krea-2-Turbo')
  assert.equal(other.length, 0)
  assert.ok(ai.some(item => item.id === 'mmaastet/krea2-lora'))
  assert.ok(ai.some(item => item.id === 'taeny1314/Krea-2-Turbo-TMH'))
  assert.ok(!ai.some(item => item.id === 'jj3550945163/Krea-2-LORA'))
  assert.ok(cn.some(item => item.id === 'jj3550945163/Krea-2-LORA'))
  assert.ok(!cn.some(item => item.id === 'mmaastet/krea2-lora'))

  const qwen = modelScopeLoraSuggestions('https://api-inference.modelscope.ai', 'Qwen/Qwen-Image-2.1-Turbo')
  assert.ok(qwen.length > 0)
  assert.ok(qwen.every(item => item.base === 'qwen21'))
  assert.ok(!qwen.some(item => item.id === 'mmaastet/krea2-lora'))

  const zimage = modelScopeLoraSuggestions('https://api-inference.modelscope.cn', 'Tongyi-MAI/Z-Image-Turbo')
  assert.ok(zimage.length > 0)
  assert.ok(zimage.every(item => item.base === 'zimage' && item.sites.includes('cn')))

  const minimax = modelScopeLoraSuggestions('https://api-inference.modelscope.ai', 'MiniMax/MiniMax-H3-Image')
  assert.ok(minimax.some(item => item.id === 'KookYan/KOOK-Minimax-H3-image-chenxing-AIGC'))
  assert.ok(minimax.every(item => item.base === 'minimax-h3'))

  const unknown = modelScopeLoraSuggestions('https://api-inference.modelscope.ai', 'some-org/Custom-Diffusion')
  assert.equal(unknown.length, 0)
})

test('ModelScope LoRA payload works for non-Krea base models', async t => {
  const calls = captureRequests(t)
  await generateImage(upstream, {
    mode: 'text', model: 'Qwen/Qwen-Image-2.1-Turbo', prompt: 'a cat', size: '16:9', quality: '2k', detail: '', n: 1,
    loras: [{ id: 'D3Modelscope/LightMagic-Qwen2.1', weight: 1 }],
  }, { signal: AbortSignal.timeout(5000) }).catch(() => {})
  assert.equal(calls[0].body.size, '1664x944')
  assert.equal(calls[0].body.loras, 'D3Modelscope/LightMagic-Qwen2.1')
})

test('ModelScope LoRA validation enforces id, count, bounds and sum=1.0', () => {
  assert.equal(normalizeModelScopeLoras(undefined).length, 0)
  assert.deepEqual(normalizeModelScopeLoras([{ id: 'a/b', weight: 1 }]), [{ id: 'a/b', weight: 1 }])
  assert.deepEqual(normalizeModelScopeLoras([{ id: 'a/b', weight: 0.6 }, { id: 'c/d', weight: 0.4 }]), [
    { id: 'a/b', weight: 0.6 }, { id: 'c/d', weight: 0.4 },
  ])
  for (const invalid of [
    [{ id: 'not-a-repo', weight: 1 }],
    [{ id: 'a/b', weight: 0 }],
    [{ id: 'a/b', weight: 1.5 }],
    [{ id: 'a/b', weight: 0.6 }, { id: 'c/d', weight: 0.5 }],
    [{ id: 'a/b', weight: 1 }, { id: 'a/b', weight: 0 }],
    Array.from({ length: MODELSCOPE_LORA_MAX_COUNT + 1 }, (_, index) => ({ id: `a/l${index}`, weight: 0.1 })),
  ]) assert.deepEqual(normalizeModelScopeLoras(invalid), [])
  assert.equal(modelScopeLoraPayload([{ id: 'a/b', weight: 1 }]), 'a/b')
  assert.deepEqual(modelScopeLoraPayload([{ id: 'a/b', weight: 0.8 }]), { 'a/b': 0.8 })
  assert.deepEqual(modelScopeLoraPayload([{ id: 'a/b', weight: 0.6 }, { id: 'c/d', weight: 0.4 }]), { 'a/b': 0.6, 'c/d': 0.4 })
})

test('ModelScope generation sends loras with the real pixel size', async t => {
  const calls = captureRequests(t)
  await generateImage(upstream, {
    mode: 'text', model, prompt: 'a cat', size: '9:16', quality: '2k', detail: 'high', n: 1,
    loras: [{ id: 'mmaastet/krea2-lora', weight: 0.6 }, { id: 'taeny1314/Krea-2-Turbo-TMH', weight: 0.4 }],
  }, { signal: AbortSignal.timeout(5000) }).catch(() => {})
  assert.equal(calls[0].url, 'https://api-inference.modelscope.ai/v1/images/generations')
  assert.equal(calls[0].body.size, '1152x2048')
  assert.deepEqual(calls[0].body.loras, { 'mmaastet/krea2-lora': 0.6, 'taeny1314/Krea-2-Turbo-TMH': 0.4 })
  assert.equal(calls[0].body.quality, undefined)
  assert.equal(calls[0].body.detail, undefined)

  calls.length = 0
  await generateImage(upstream, {
    mode: 'text', model, prompt: 'a cat', size: 'auto', quality: 'auto', detail: '', n: 1,
    loras: [{ id: 'mmaastet/krea2-lora', weight: 1 }],
  }, { signal: AbortSignal.timeout(5000) }).catch(() => {})
  assert.equal(calls[0].body.size, undefined)
  assert.equal(calls[0].body.loras, 'mmaastet/krea2-lora')
})

test('channel extraBody.loras remains available and loses to explicit selection', async t => {
  const calls = captureRequests(t)
  const channel = { ...upstream, extraBody: { loras: 'channel/LoRA' } }
  await generateImage(channel, {
    mode: 'text', model, prompt: 'a cat', size: '1:1', quality: '1k', detail: '', n: 1,
    loras: [{ id: 'selected/LoRA', weight: 1 }],
  }, { signal: AbortSignal.timeout(5000) }).catch(() => {})
  assert.equal(calls[0].body.loras, 'selected/LoRA')
})
