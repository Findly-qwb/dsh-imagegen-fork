import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loraPreviewKey, readLoraPreview, saveLoraPreview, previewDataUrl } from '../src/lora-preview-store.ts'
import { fetchModelScopeLoraInfo } from '../src/modelscope-lora-info.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='

test('LoRA preview cache key is stable, order-independent and includes weights', () => {
  const a = loraPreviewKey('ch', 'org/model', [{ id: 'a/b', weight: 0.6 }, { id: 'c/d', weight: 0.4 }], 'a cat')
  const b = loraPreviewKey('ch', 'org/model', [{ id: 'c/d', weight: 0.4 }, { id: 'a/b', weight: 0.6 }], 'a cat')
  const weightChanged = loraPreviewKey('ch', 'org/model', [{ id: 'a/b', weight: 0.2 }, { id: 'c/d', weight: 0.8 }], 'a cat')
  const promptChanged = loraPreviewKey('ch', 'org/model', [{ id: 'a/b', weight: 0.6 }, { id: 'c/d', weight: 0.4 }], 'a dog')
  assert.equal(a, b)
  assert.notEqual(a, weightChanged)
  assert.notEqual(a, promptChanged)
})

test('LoRA preview cache persists one sample and ignores malformed records', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-lora-preview-'))
  const key = loraPreviewKey('ch', 'org/model', [{ id: 'a/b', weight: 1 }], 'a cat')
  assert.equal(await readLoraPreview(key, root), undefined)
  const preview = { dataUrl: `data:image/png;base64,${png}`, loras: ['a/b'], prompt: 'a cat', createdAt: Date.now() }
  await saveLoraPreview(key, preview, root)
  assert.deepEqual(await readLoraPreview(key, root), preview)
  await writeFile(path.join(root, 'lora-previews.json'), '{broken', 'utf8')
  assert.equal(await readLoraPreview(key, root), undefined)
  const raw = await readFile(path.join(root, 'lora-previews.json'), 'utf8')
  assert.equal(raw, '{broken')
})

test('previewDataUrl detects only real image bytes', () => {
  assert.equal(previewDataUrl(png), `data:image/png;base64,${png}`)
  assert.equal(previewDataUrl('not-base64-image'), undefined)
})

test('ModelScope LoRA info accepts only owner/repo ids on ModelScope hosts', async t => {
  assert.equal(await fetchModelScopeLoraInfo('https://api.openai.com/v1', 'a/b'), undefined)
  assert.equal(await fetchModelScopeLoraInfo('https://api-inference.modelscope.ai', 'invalid-id'), undefined)
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).startsWith('https://modelscope.ai/')) return Response.json({ Code: 10010205001, Message: 'record not found' }, { status: 404 })
    assert.equal(url, 'https://modelscope.cn/api/v1/models/jj3550945163/Krea-2-LORA')
    return Response.json({ Data: {
      AigcType: 'LoRA', Name: 'Krea-2-LORA', ChineseName: 'krea脸模', Stars: 102, Downloads: 1427,
      ReadMeContent: '# krea脸模\n## 触发词\nkrea_face, 1.0\n这是一段足够长的模型介绍文字，用于验证详情抽取是否正确。',
    } })
  })
  const info = await fetchModelScopeLoraInfo('https://api-inference.modelscope.ai', 'jj3550945163/Krea-2-LORA')
  assert.ok(info !== undefined)
  assert.equal(info.title, 'krea脸模')
  assert.equal(info.url, 'https://modelscope.cn/models/jj3550945163/Krea-2-LORA')
  assert.equal(info.stars, 102)
  assert.equal(info.downloads, 1427)
  assert.ok(info.description.includes('模型介绍文字'))
  assert.deepEqual(info.triggers, ['krea_face, 1.0'])
})
