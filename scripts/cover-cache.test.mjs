import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
const root = await mkdtemp(path.join(tmpdir(), 'dsh-cover-cache-'))
process.env.DSH_HOME = root
const { readCachedCover, saveCachedCover, clearCoverMemoryCache } = await import('../src/cover-cache.ts')
const url = 'https://resources.modelscope.cn/cover-images/abc.png'

test('cover cache rejects non-ModelScope URLs', async () => {
  assert.equal(await readCachedCover('https://evil.example.com/cover-images/abc.png'), undefined)
  await saveCachedCover('https://evil.example.com/cover-images/abc.png', 'image/png', png)
  assert.equal(await readCachedCover('https://evil.example.com/cover-images/abc.png'), undefined)
  assert.equal(await readCachedCover('https://resources.modelscope.cn/other/abc.png'), undefined)
})

test('cover cache round-trips through disk after memory is cleared', async () => {
  assert.equal(await readCachedCover(url), undefined)
  await saveCachedCover(url, 'image/png', png)
  assert.deepEqual(await readCachedCover(url), { mime: 'image/png', bytes: png })
  clearCoverMemoryCache()
  assert.deepEqual(await readCachedCover(url), { mime: 'image/png', bytes: png })
  const dir = path.join(root, 'dsh-imagegen', 'lora-covers')
  const meta = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8'))
  assert.equal(Object.keys(meta).length, 1)
})

test('corrupt cached bytes are ignored', async () => {
  clearCoverMemoryCache()
  const dir = path.join(root, 'dsh-imagegen', 'lora-covers')
  const meta = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8'))
  const key = Object.keys(meta)[0]
  await writeFile(path.join(dir, `${key}.bin`), Buffer.from('x'))
  assert.equal(await readCachedCover(url), undefined)
})
