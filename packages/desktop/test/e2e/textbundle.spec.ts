import { expect, test } from '@playwright/test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { ElectronApplication } from 'playwright'
import yauzl, { type Entry } from 'yauzl'
import { expectNoRendererErrors, launchElectron, sendIpcToRenderer, setSourceMarkdown } from './helpers'

const setSaveTarget = (app: ElectronApplication, target: string | null) =>
  app.evaluate(({ dialog }, filePath) => {
    const state = globalThis as typeof globalThis & {
      bundleTestDialog?: { defaultPath?: string; filters?: { extensions: string[] }[] }
    }
    delete state.bundleTestDialog
    dialog.showSaveDialog = (async(...args: unknown[]) => {
      state.bundleTestDialog = args.at(-1) as typeof state.bundleTestDialog
      return { canceled: filePath === null, filePath: filePath ?? '' }
    }) as typeof dialog.showSaveDialog
  }, target)

const readPackEntries = (pathname: string): Promise<Map<string, Buffer>> => new Promise((resolve, reject) => {
  yauzl.open(pathname, { lazyEntries: true }, (error, archive) => {
    if (error || !archive) {
      reject(error ?? new Error('The TextPack archive was not opened'))
      return
    }
    const entries = new Map<string, Buffer>()
    archive.on('error', reject)
    archive.on('end', () => resolve(entries))
    archive.on('entry', (entry: Entry) => {
      archive.openReadStream(entry, (streamError, stream) => {
        if (streamError || !stream) {
          archive.close()
          reject(streamError ?? new Error('The TextPack entry was not opened'))
          return
        }
        const chunks: Buffer[] = []
        stream.on('data', chunk => chunks.push(Buffer.from(chunk)))
        stream.on('error', error => {
          archive.close()
          reject(error)
        })
        stream.on('end', () => {
          entries.set(entry.fileName, Buffer.concat(chunks))
          archive.readEntry()
        })
      })
    })
    archive.readEntry()
  })
})

const selectedFormat = (app: ElectronApplication) => app.evaluate(() => {
  const state = globalThis as typeof globalThis & {
    bundleTestDialog?: { filters?: { extensions: string[] }[] }
  }
  return state.bundleTestDialog?.filters?.[0]?.extensions
})

test('TextBundle first save, image staging, export and Save As use separate destinations', async() => {
  test.setTimeout(75_000)
  const root = mkdtempSync(join(tmpdir(), 'marktext-textbundle-e2e-'))
  const bundle = join(root, 'Camera Notes.textbundle')
  const body = join(bundle, 'text.md')
  const assets = join(bundle, 'assets')
  const exported = join(root, 'Sharing copy.textpack')
  const pack = join(root, 'Working copy.textpack')
  const roundTrip = join(root, 'Local copy.textbundle')
  let running: ElectronApplication | null = null
  try {
    const { app, page } = await launchElectron([], {
      userDataDir: join(root, 'profile'),
      preferences: { language: 'en', autoSave: false },
      suppressErrorDialog: true
    })
    running = app
    const active = page.locator('.tabs-container > li.active')
    const editor = page.getByRole('textbox', { name: 'Document', exact: true })
    await setSourceMarkdown(page, app, '# New note')
    await setSaveTarget(app, null)
    await sendIpcToRenderer(app, 'mt::editor-ask-file-save')
    await expect.poll(() => selectedFormat(app)).toContain('md')

    await page.evaluate(async() => {
      await window.electron.ipcRenderer.invoke('mt::preferences::update', { newDocumentSaveFormat: 'textbundle' })
    })
    await setSaveTarget(app, bundle)
    await sendIpcToRenderer(app, 'mt::editor-ask-file-save')
    await expect.poll(() => selectedFormat(app)).toEqual(['textbundle'])
    await expect(active).toHaveAttribute('title', bundle)
    await expect(active).toContainText('Camera Notes')
    expect(readFileSync(body, 'utf8')).toContain('New note')
    expect(readdirSync(assets)).toEqual([])

    await page.evaluate(pathname => window.electron.ipcRenderer.send('mt::open-file', pathname, {}), body)
    await expect(page.locator('.tabs-container > li')).toHaveCount(1)
    await expect(active).toHaveAttribute('title', bundle)

    await editor.click()
    await page.keyboard.press('End')
    await editor.evaluate(node => {
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRQ0AAAAASUVORK5CYII='
      const bytes = Uint8Array.from(atob(png), char => char.charCodeAt(0))
      const transfer = new DataTransfer()
      transfer.items.add(new File([bytes], 'pixel.png', { type: 'image/png' }))
      node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
    })
    const staged = page.locator('img[src*="textbundle-images"]').first()
    await expect.poll(() => staged.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
    await expect(active).toHaveClass(/unsaved/)
    expect(readdirSync(assets)).toEqual([])

    await setSaveTarget(app, exported)
    await app.evaluate(({ BrowserWindow, Menu }) => {
      const fileMenu = Menu.getApplicationMenu()?.items.find(item => item.label === 'File')
      const exportMenu = fileMenu?.submenu?.items.find(item => item.submenu?.items.some(child => child.label === 'Export as TextPack…'))
      const command = exportMenu?.submenu?.items.find(item => item.label === 'Export as TextPack…')
      const window = BrowserWindow.getAllWindows()[0]
      if (!command || !window) throw new Error('TextPack export menu was not found')
      command.click(command, window, {})
    })
    await expect.poll(() => existsSync(exported)).toBe(true)
    await expect(active).toHaveAttribute('title', bundle)
    await expect(active).toHaveClass(/unsaved/)
    expect(readdirSync(assets)).toEqual([])

    await sendIpcToRenderer(app, 'mt::editor-ask-file-save')
    await expect.poll(() => readFileSync(body, 'utf8')).toMatch(/assets\/[^)]+\.png/)
    await expect(active).not.toHaveClass(/unsaved/)
    expect(readdirSync(assets)).toHaveLength(1)

    await setSaveTarget(app, pack)
    await sendIpcToRenderer(app, 'mt::editor-ask-file-save-as')
    await expect.poll(() => selectedFormat(app)).toEqual(['textbundle'])
    await expect(active).toHaveAttribute('title', pack)
    await setSaveTarget(app, roundTrip)
    await sendIpcToRenderer(app, 'mt::editor-ask-file-save-as')
    await expect.poll(() => selectedFormat(app)).toEqual(['textpack'])
    await expect(active).toHaveAttribute('title', roundTrip)
    expect(readFileSync(join(roundTrip, 'text.md'), 'utf8')).toContain('assets/')
    await expectNoRendererErrors(app)
  } finally {
    if (running) await running.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('The sidebar and Quick Open treat a bundle as one document and watch its body', async() => {
  const root = mkdtempSync(join(tmpdir(), 'marktext-textbundle-sidebar-'))
  const notes = join(root, 'notes')
  const bundle = join(notes, 'Field Guide.textbundle')
  const text = join(bundle, 'text.md')
  mkdirSync(join(bundle, 'assets'), { recursive: true })
  writeFileSync(join(bundle, 'info.json'), '{"version":2}')
  writeFileSync(text, '# Initial state')
  writeFileSync(join(bundle, 'assets', 'Private.md'), '# Attachment\n\nExternal edit')
  let running: ElectronApplication | null = null
  try {
    const { app, page } = await launchElectron([notes], {
      userDataDir: join(root, 'profile'),
      preferences: { language: 'en', autoSave: false },
      windowLayout: { showSideBar: true, showTabBar: true }
    })
    running = app
    const row = page.locator('.side-bar-file').filter({ hasText: 'Field Guide' })
    await expect(row).toHaveCount(1)
    await expect(row).toHaveAttribute('data-tree-directory', 'false')
    await expect(page.locator('.side-bar-file').filter({ hasText: 'Private' })).toHaveCount(0)
    await sendIpcToRenderer(app, 'mt::execute-command-by-id', 'file.quick-open')
    const input = page.locator('input.search:visible').first()
    await input.pressSequentially('Field Guide')
    await expect(page.locator('.commands li.command-item:visible').filter({ hasText: 'Field Guide' })).toHaveCount(1)
    await input.press('Enter')

    const editor = page.getByRole('textbox', { name: 'Document', exact: true })
    await expect(editor).toContainText('Initial state')
    writeFileSync(text, '# External edit')
    await expect(editor).toContainText('External edit')
    await expect(page.locator('.tabs-container > li.active')).toHaveAttribute('title', bundle)

    await page.locator('.side-bar .search-button').click()
    const search = page.locator('.side-bar-search .search-input')
    await search.fill('External edit')
    await search.press('Enter')
    await expect(page.locator('.search-result-item')).toHaveCount(1)
    await expect(page.locator('.source-path')).toContainText('Field Guide.textbundle')
  } finally {
    if (running) await running.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Launching with a bundle directory opens the document instead of the folder tree', async() => {
  const root = mkdtempSync(join(tmpdir(), 'marktext-textbundle-launch-'))
  const bundle = join(root, 'Direct Launch.textbundle')
  mkdirSync(bundle)
  writeFileSync(join(bundle, 'info.json'), '{"version":2}')
  writeFileSync(join(bundle, 'text.md'), '# Opened from a directory path')
  let running: ElectronApplication | null = null
  try {
    const { app, page } = await launchElectron([bundle], {
      userDataDir: join(root, 'profile'),
      preferences: { language: 'en' }
    })
    running = app
    await expect(page.getByRole('textbox', { name: 'Document', exact: true })).toContainText('Opened from a directory path')
    await expect(page.locator('.tabs-container > li.active')).toHaveAttribute('title', bundle)
  } finally {
    if (running) await running.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('TextBundle and TextPack round trips preserve heading syntax, tabs, Unicode spaces and images', async() => {
  test.setTimeout(90_000)
  const root = mkdtempSync(join(tmpdir(), 'mt-bundle-syntax-roundtrip-'))
  const bundle = join(root, 'Syntax.textbundle')
  const pack = join(root, 'Syntax.textpack')
  const converted = join(root, 'Converted.textbundle')
  const source = [
    '  ##\t title  ####  ', '',
    'Setext heading', '===\t', '',
    '#\u00a0literal paragraph', '',
    '# X ##\u00a0', '',
    '- a', '\t~~~python', '\t\tpass', '', '\t~~~', '',
    '~~~\u00a0js meta\u2003', 'x', '~~~', '',
    '| \u00a0head\u00a0 |', '| --- |', '| \u2003body\u2003 |', '',
    '![pixel](assets/pixel.png)', ''
  ].join('\n')
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRQ0AAAAASUVORK5CYII=', 'base64')
  mkdirSync(join(bundle, 'assets'), { recursive: true })
  writeFileSync(join(bundle, 'info.json'), '{"version":2}')
  writeFileSync(join(bundle, 'text.md'), source)
  writeFileSync(join(bundle, 'assets', 'pixel.png'), pixel)
  const preferences = {
    language: 'en', autoSave: false, endOfLine: 'lf',
    trimUnnecessaryCodeBlockEmptyLines: false, listIndentation: 'tab'
  }
  const sessionBase = resolve(join(tmpdir(), 'marktext-textpack-sessions'))
  const ownedSessions = new Set<string>()
  const recordPackWorkspace = (workspace: string): void => {
    const location = resolve(workspace)
    const session = dirname(location)
    if (dirname(session) !== sessionBase || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(basename(session)) || basename(location) !== 'content') return
    const manifest = JSON.parse(readFileSync(join(session, 'manifest.json'), 'utf8')) as { physicalPath: string }
    if (resolve(manifest.physicalPath) !== resolve(pack)) throw new Error('The workspace belongs to a different document')
    ownedSessions.add(session)
  }
  const cleanPackWorkspaces = (): void => {
    for (const session of ownedSessions) {
      if (dirname(session) !== sessionBase) throw new Error('Unexpected session cleanup path')
      rmSync(session, { recursive: true, force: true })
    }
  }
  let running: ElectronApplication | null = null
  try {
    const first = await launchElectron([bundle], {
      userDataDir: join(root, 'bundle-profile'), preferences, suppressErrorDialog: true
    })
    running = first.app
    const firstImage = first.page.locator('img[src*="pixel.png"]').first()
    await expect.poll(() => firstImage.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
    await setSourceMarkdown(first.page, first.app, source.replace('Setext heading', 'Edited heading'))
    await sendIpcToRenderer(first.app, 'mt::editor-ask-file-save')
    const bodyPath = join(bundle, 'text.md')
    await expect.poll(() => readFileSync(bodyPath, 'utf8')).toContain('Edited heading')
    await expect(first.page.locator('.tabs-container > li.active')).not.toHaveClass(/unsaved/)
    const saved = readFileSync(bodyPath, 'utf8')
    const runtime = await first.page.evaluate(() => {
      type CodeElement = Element & { __MUYA_BLOCK__?: {
        getState(): { text: string }
        muya: { options: { trimUnnecessaryCodeBlockEmptyLines: boolean; listIndentation: string | number } }
      } }
      const blocks = Array.from(document.querySelectorAll<CodeElement>('.mu-code-block'))
      const options = blocks[0]?.__MUYA_BLOCK__?.muya.options
      return {
        trimUnnecessaryCodeBlockEmptyLines: options?.trimUnnecessaryCodeBlockEmptyLines,
        codePayloads: blocks.map(block => block.__MUYA_BLOCK__?.getState().text)
      }
    })
    expect(runtime.trimUnnecessaryCodeBlockEmptyLines).toBe(false)
    expect(runtime.codePayloads).toEqual(['\tpass\n', 'x'])

    await test.info().attach('first-save-syntax.json', {
      body: Buffer.from(JSON.stringify({ saved, lines: saved.split('\n'), runtime }, null, 2)),
      contentType: 'application/json'
    })

    for (const fragment of [
      '  ##\t title  ####  \n', 'Edited heading\n===\t\n',
      '#\u00a0literal paragraph\n', '# X ##\u00a0\n',
      '~~~\u00a0js meta\u2003\nx\n~~~',
      '\u00a0head\u00a0', '\u2003body\u2003', '![pixel](assets/pixel.png)'
    ]) expect(saved).toContain(fragment)
    expect(saved).toMatch(/^([ \t]+)~~~python\n\1\tpass\n(?:\1)?\n\1~~~$/m)
    expect(readFileSync(join(bundle, 'assets', 'pixel.png'))).toEqual(pixel)
    await setSaveTarget(first.app, pack)
    await sendIpcToRenderer(first.app, 'mt::editor-ask-file-save-as')
    await expect(first.page.locator('.tabs-container > li.active')).toHaveAttribute('title', pack)
    const previousRoot = await first.page.evaluate(() => window.DIRNAME)
    recordPackWorkspace(previousRoot)
    expect(previousRoot).not.toBe(bundle)
    const archived = await readPackEntries(pack)
    expect(archived.get('text.md')?.toString('utf8')).toBe(saved)
    expect(archived.get('assets/pixel.png')).toEqual(pixel)
    await sendIpcToRenderer(first.app, 'mt::editor-close-tab')
    await expect.poll(() => existsSync(previousRoot)).toBe(false)
    await expectNoRendererErrors(first.app)
    await first.app.close()
    running = null

    const second = await launchElectron([pack], {
      userDataDir: join(root, 'pack-profile'), preferences, suppressErrorDialog: true
    })
    running = second.app
    const secondImage = second.page.locator('img[src*="pixel.png"]').first()
    await expect.poll(() => secondImage.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
    const extracted = await second.page.evaluate(() => window.DIRNAME)
    recordPackWorkspace(extracted)
    expect(extracted).not.toBe(previousRoot)
    expect(readFileSync(join(extracted, 'text.md'), 'utf8')).toBe(saved)
    expect(readFileSync(join(extracted, 'assets', 'pixel.png'))).toEqual(pixel)
    await setSaveTarget(second.app, converted)
    await sendIpcToRenderer(second.app, 'mt::editor-ask-file-save-as')
    await expect(second.page.locator('.tabs-container > li.active')).toHaveAttribute('title', converted)
    expect(readFileSync(join(converted, 'text.md'), 'utf8')).toBe(saved)
    expect(readFileSync(join(converted, 'assets', 'pixel.png'))).toEqual(pixel)
    await expectNoRendererErrors(second.app)
    await second.app.close()
    running = null

    const third = await launchElectron([converted], {
      userDataDir: join(root, 'roundtrip-profile'), preferences, suppressErrorDialog: true
    })
    running = third.app
    await expect(third.page.getByRole('textbox', { name: 'Document', exact: true })).toContainText('Edited heading')
    await expect.poll(() => third.page.locator('img[src*="pixel.png"]').first()
      .evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
    expect(readFileSync(join(converted, 'text.md'), 'utf8')).toBe(saved)
    await expectNoRendererErrors(third.app)
  } finally {
    try {
      if (running) {
        try {
          const page = running.windows()[0]
          const workspace = page ? await page.evaluate(() => window.DIRNAME).catch(() => null) : null
          if (workspace) recordPackWorkspace(workspace)
        } finally {
          await running.close()
        }
      }
    } finally {
      try {
        cleanPackWorkspaces()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    }
  }
})
