import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

// templates-store resolves its data root from the OS home directory at module
// load, so point HOME (POSIX) and USERPROFILE (Windows os.homedir()) at a
// throwaway directory before importing it.
const root = await mkdtemp(path.join(tmpdir(), 'dsh-template-images-'))
process.env.HOME = root
process.env.USERPROFILE = root
process.env.DSH_HOME = root
const { readTemplateImage, clearTemplateMemo, resetTemplateImageCacheForTests, setTemplateImageBudgetForTests, readTemplateThumb, saveTemplateThumb } = await import('../src/templates-store.ts')

/** 6-byte JPEG stub: enough for the proxy's magic-byte sniffing. */
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x00])

/** Wait until a cache file disappears (eviction runs behind the response). */
async function waitGone(file) {
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    try {
      await stat(file)
    } catch {
      return true
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return false
}

/** Wait until a cache file exists. */
async function waitPresent(file) {
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    try {
      await stat(file)
      return true
    } catch { /* not written yet */ }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return false
}

test('template image cache evicts least-recently-used files past the budget', async () => {
  const savedFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg', 'content-length': String(jpeg.length) } })
  try {
    clearTemplateMemo()
    // Two images fit (12 bytes); the third pushes past a 12-byte budget.
    setTemplateImageBudgetForTests(12)
    const dir = path.join(root, '.dsh', 'dsh-imagegen', 'template-images', 'vibeui')
    const first = path.join(dir, 'case444.jpg')
    const second = path.join(dir, 'case443.jpg')
    const third = path.join(dir, 'case442.jpg')
    const a = await readTemplateImage('vibeui', 'case444.jpg')
    const b = await readTemplateImage('vibeui', 'case443.jpg')
    assert.ok(a !== undefined && b !== undefined, 'known case images are served from the mock upstream')
    assert.ok(await waitPresent(first), 'first image is cached on disk')
    assert.ok(await waitPresent(second), 'second image is cached on disk')
    const c = await readTemplateImage('vibeui', 'case442.jpg')
    assert.ok(c !== undefined)
    assert.ok(await waitGone(first), 'the least-recently-used file is evicted once the budget is exceeded')
    assert.ok(await waitPresent(second) && await waitPresent(third), 'the newer files stay cached')
    // Reading the second file marks it recent: the third becomes the next victim.
    await new Promise(resolve => setTimeout(resolve, 1100))
    const b2 = await readTemplateImage('vibeui', 'case443.jpg')
    assert.ok(b2 !== undefined)
    const d = await readTemplateImage('vibeui', 'case444.jpg')
    assert.ok(d !== undefined)
    assert.ok(await waitGone(third), 'the stale third file is evicted, not the just-read second one')
  } finally {
    globalThis.fetch = savedFetch
    await resetTemplateImageCacheForTests()
    setTemplateImageBudgetForTests(undefined)
  }
})

test('template image cache keeps files within the budget untouched', async () => {
  const savedFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(jpeg, { status: 200, headers: { 'content-type': 'image/jpeg' } })
  try {
    clearTemplateMemo()
    await resetTemplateImageCacheForTests()
    setTemplateImageBudgetForTests(1024)
    const dir = path.join(root, '.dsh', 'dsh-imagegen', 'template-images', 'vibeui')
    const file = path.join(dir, 'case441.jpg')
    await writeFile(file, jpeg)
    const read = await readTemplateImage('vibeui', 'case441.jpg')
    assert.deepEqual(read?.data, jpeg)
    assert.ok(await waitPresent(file), 'a cache hit inside the budget is never evicted')
    assert.equal((await readFile(file)).length, jpeg.length)
  } finally {
    globalThis.fetch = savedFetch
    await resetTemplateImageCacheForTests()
    setTemplateImageBudgetForTests(undefined)
  }
})

test('template card thumbnails are validated, cached and rejected outside the active list', async () => {
  clearTemplateMemo()
  const dataUrl = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]).toString('base64')}`
  assert.equal(await readTemplateThumb('vibeui', 'case444.jpg'), undefined, 'cold cache has no thumbnail')
  assert.equal(await saveTemplateThumb('vibeui', 'not-in-list.jpg', dataUrl), undefined, 'unknown references are rejected')
  assert.equal(await saveTemplateThumb('vibeui', 'case444.jpg', 'data:image/png;base64,AAAA'), undefined, 'only JPEG thumbnails are accepted')
  assert.equal(await saveTemplateThumb('vibeui', 'case444.jpg', 'data:image/jpeg;base64,' + Buffer.alloc(200 * 1024, 1).toString('base64')), undefined, 'oversized thumbnails are rejected')
  const saved = await saveTemplateThumb('vibeui', 'case444.jpg', dataUrl)
  assert.match(saved ?? '', /^[0-9a-f]{32}-384\.jpg$/, 'cache file is a hashed JPEG name carrying the thumbnail edge')
  assert.ok((await readTemplateThumb('vibeui', 'case444.jpg')) !== undefined, 'stored thumbnail round-trips')
  assert.equal(await readTemplateThumb('nope', 'case444.jpg'), undefined, 'unknown sources are rejected')
})
