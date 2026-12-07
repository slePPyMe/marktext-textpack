import { expect, test } from '@playwright/test'
import { createWriteStream, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import yazl from 'yazl'
import type { ElectronApplication, Page } from 'playwright'
import {
  expectNoRendererErrors, getMarkdownContent, launchElectron, sendIpcToRenderer,
  setSourceMarkdown, waitForEditor
} from './helpers'

interface ObservedDiskChange {
  rawSha256?: string
  resourcePath?: string
  reloadToken?: string
}

const observeDiskChanges = async(page: Page, pathname: string): Promise<void> => {
  await page.evaluate(expectedPath => {
    const state = window as Window & { observedDiskChanges?: ObservedDiskChange[] }
    state.observedDiskChanges = []
    window.electron.ipcRenderer.on('mt::update-file', (_event, payload) => {
      const event = payload as {
        type: string
        change: { pathname: string; data?: ObservedDiskChange & { rawBaseline?: { rawSha256?: string } } }
      }
      if (event.type !== 'change' || event.change.pathname !== expectedPath) return
      state.observedDiskChanges?.push({
        ...event.change.data,
        rawSha256: event.change.data?.rawBaseline?.rawSha256
      })
    })
  }, pathname)
}

const diskChangeCount = (page: Page, rawSha256: string): Promise<number> => page.evaluate(expectedSha =>
  (window as Window & { observedDiskChanges?: ObservedDiskChange[] }).observedDiskChanges
    ?.filter(change => change.rawSha256 === expectedSha).length ?? 0, rawSha256
)

test('matching external Markdown advances the baseline and later repeated bytes preserve unsaved edits', async() => {
  const root = mkdtempSync(join(tmpdir(), 'mt-disk-baseline-'))
  const pathname = join(root, 'note.md')
  writeFileSync(pathname, 'Original A.\n')
  let running: ElectronApplication | null = null
  try {
    const { app, page } = await launchElectron([pathname], {
      preferences: { language: 'en', autoSave: false }, suppressErrorDialog: true
    })
    running = app
    await waitForEditor(page)
    await setSourceMarkdown(page, app, 'Matching B.\n')
    const matching = await getMarkdownContent(page, app)
    const matchingSha = createHash('sha256').update(matching).digest('hex')
    await observeDiskChanges(page, pathname)
    writeFileSync(pathname, matching)
    await expect.poll(() => diskChangeCount(page, matchingSha)).toBeGreaterThan(0)
    await expect(page.locator('.editor-notifications')).not.toBeVisible()

    await setSourceMarkdown(page, app, 'Unsaved C.\n')
    const dirty = await getMarkdownContent(page, app)
    const changes = await diskChangeCount(page, matchingSha)
    writeFileSync(pathname, matching)
    await expect.poll(() => diskChangeCount(page, matchingSha)).toBeGreaterThan(changes)
    await expect(page.locator('.editor-notifications')).not.toBeVisible()
    expect(await getMarkdownContent(page, app)).toBe(dirty)
    await expect(page.locator('.tabs-container > li.unsaved')).toHaveCount(1)

    await sendIpcToRenderer(app, 'mt::editor-ask-file-save')
    await expect.poll(() => readFileSync(pathname, 'utf8')).toBe(dirty)
    await expect(page.locator('.tabs-container > li.unsaved')).toHaveCount(0)
    await expectNoRendererErrors(app)
    await app.close()
    running = null

    const reopened = await launchElectron([pathname], {
      preferences: { language: 'en', autoSave: false }, suppressErrorDialog: true
    })
    running = reopened.app
    await expect.poll(() => getMarkdownContent(reopened.page, reopened.app)).toBe(dirty)
    await expect(reopened.page.locator('.editor-notifications')).not.toBeVisible()
    await expectNoRendererErrors(reopened.app)
  } finally {
    if (running) await running.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('a genuinely different external Markdown version still asks before replacing unsaved text', async() => {
  const root = mkdtempSync(join(tmpdir(), 'mt-disk-conflict-'))
  const pathname = join(root, 'note.md')
  writeFileSync(pathname, 'Original A.\n')
  const { app, page } = await launchElectron([pathname], {
    preferences: { language: 'en', autoSave: false }, suppressErrorDialog: true
  })
  try {
    await waitForEditor(page)
    await setSourceMarkdown(page, app, 'Unsaved C.\n')
    const dirty = await getMarkdownContent(page, app)
    const external = 'Different external D.\n'
    await observeDiskChanges(page, pathname)
    writeFileSync(pathname, external)
    const externalSha = createHash('sha256').update(external).digest('hex')
    await expect.poll(() => diskChangeCount(page, externalSha)).toBeGreaterThan(0)
    await expect(page.getByText(/has been changed on disk/)).toBeVisible()
    expect(await getMarkdownContent(page, app)).toBe(dirty)
    expect(readFileSync(pathname, 'utf8')).toBe('Different external D.\n')
    await expectNoRendererErrors(app)
  } finally {
    await app.close()
    rmSync(root, { recursive: true, force: true })
  }
})

const packMarkdown = '# Pack\n\n![pixel](assets/pixel.png)\n'
const onePixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRQ0AAAAASUVORK5CYII=',
  'base64'
)

const writePack = async(pathname: string, image: Buffer): Promise<Buffer> => {
  const archive = new yazl.ZipFile()
  archive.addBuffer(Buffer.from('{"version":2,"type":"net.daringfireball.markdown"}'), 'info.json')
  archive.addBuffer(Buffer.from(packMarkdown), 'text.md')
  archive.addBuffer(image, 'assets/pixel.png')
  archive.end()
  const staged = pathname + '.next'
  await pipeline(archive.outputStream, createWriteStream(staged))
  renameSync(staged, pathname)
  return readFileSync(pathname)
}

const imageWidth = (page: Page): Promise<number> => page.locator('img[src*="pixel.png"]').first()
  .evaluate(image => (image as HTMLImageElement).naturalWidth)

for (const dirty of [false, true]) {
  test('an image-only TextPack update preserves the correct resources with dirty=' + dirty, async() => {
    const root = mkdtempSync(join(tmpdir(), 'mt-pack-image-change-'))
    const pathname = join(root, 'note.textpack')
    await writePack(pathname, onePixel)
    const { app, page } = await launchElectron([pathname], {
      preferences: { language: 'en', autoSave: false }, suppressErrorDialog: true
    })
    try {
      await expect.poll(() => imageWidth(page)).toBe(1)
      const oldRoot = await page.evaluate(() => window.DIRNAME)
      const oldImage = readFileSync(join(oldRoot, 'assets', 'pixel.png'))
      if (dirty) {
        await setSourceMarkdown(page, app, '# Unsaved local edits\n\n![pixel](assets/pixel.png)\n')
        await expect.poll(() => imageWidth(page)).toBe(1)
      }
      const originalText = await getMarkdownContent(page, app)
      await expect(page.locator('.tabs-container > li.unsaved')).toHaveCount(dirty ? 1 : 0)
      await observeDiskChanges(page, pathname)
      const larger = Buffer.from(await app.evaluate(({ nativeImage }) => nativeImage
        .createFromBitmap(Buffer.from([0, 0, 255, 255, 0, 255, 0, 255]), { width: 2, height: 1 })
        .toPNG().toString('base64')), 'base64')
      expect(await app.evaluate(({ nativeImage }, data) =>
        nativeImage.createFromBuffer(Buffer.from(data, 'base64')).getSize().width, larger.toString('base64')
      )).toBe(2)
      const newPack = await writePack(pathname, larger)
      const notification = page.locator('.editor-notifications')
      if (dirty) {
        await expect(notification).toContainText('has been changed on disk')
        const newSha = createHash('sha256').update(newPack).digest('hex')
        const pendingRoot = await page.evaluate(expectedSha =>
          (window as Window & { observedDiskChanges?: ObservedDiskChange[] }).observedDiskChanges
            ?.find(change => change.rawSha256 === expectedSha && change.reloadToken)?.resourcePath ?? '', newSha
        )
        expect(pendingRoot).not.toBe('')
        expect(pendingRoot).not.toBe(oldRoot)
        expect(existsSync(pendingRoot)).toBe(true)
        await notification.locator('button[aria-label]').click()
        await expect(notification).not.toBeVisible()
        await expect.poll(() => existsSync(pendingRoot)).toBe(false)
        expect(await page.evaluate(() => window.DIRNAME)).toBe(oldRoot)
        expect(await imageWidth(page)).toBe(1)
        expect(readFileSync(join(oldRoot, 'assets', 'pixel.png'))).toEqual(oldImage)
        expect(await getMarkdownContent(page, app)).toBe(originalText)
        await expect(page.locator('.tabs-container > li.unsaved')).toHaveCount(1)
      } else {
        try {
          await expect.poll(() => imageWidth(page)).toBe(2)
        } finally {
          const state = await page.evaluate(() => ({
            dirname: window.DIRNAME,
            dirtyTabs: document.querySelectorAll('.tabs-container > li.unsaved').length,
            notification: document.querySelector('.editor-notifications')?.textContent ?? '',
            images: Array.from(document.querySelectorAll<HTMLImageElement>('img[src*="pixel.png"]'))
              .map(image => ({ src: image.src, naturalWidth: image.naturalWidth }))
          }))
          await test.info().attach('textpack-resource-reload-state', {
            body: JSON.stringify({ oldRoot, ...state }), contentType: 'application/json'
          })
        }
        expect(await page.evaluate(() => window.DIRNAME)).not.toBe(oldRoot)
        await expect(notification).not.toBeVisible()
        expect(await getMarkdownContent(page, app)).toBe(originalText)
      }
      expect(readFileSync(pathname)).toEqual(newPack)
      await expectNoRendererErrors(app)
    } finally {
      await app.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
}
