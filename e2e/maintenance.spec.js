import { test, expect } from '@playwright/test'
import { openPlanner, writeFile, readFile, waitForBoard, listFiles, seedPlan, planWith } from './helpers.js'

async function openSupport(page) {
  await page.goto('/?support')
  await waitForBoard(page)
}

async function settings(page) {
  await page.getByRole('button', { name: /Settings/ }).first().click()
  return page.locator('.settings-dialog')
}

test('default sidebar prioritizes the board, active journals and Docs without discarding alternate files', async ({ page }) => {
  const alternates = ['planner-board.md', 'planner-rave-2.md', 'planner-rave.md', 'planner-shiv-devbox.md']
  await seedPlan(page, planWith({
    today: ['| 17 | - | Canonical Today task | - | 2026-12-21 | |'],
    deferred: ['| 23 | - | Canonical Deferred task | - | 2026-12-21 | | |'],
  }), {
    ...Object.fromEntries(alternates.map(name => [name, `# Alternate board: ${name}`])),
    'planner-completed.md': '# Completed Tasks\n\n## Past tasks\n\n| ID | Task |\n| --- | --- |\n| 42 | Archived task |',
    'journal/task-17.md': '# Task 17: Today journal\n\nActive note.',
    'journal/task-23.md': '# Task 23: Deferred journal',
    'journal/task-42.md': '# Task 42: Archived journal',
    'Career/notes.md': '# Career',
  })

  const sidebar = page.locator('.sidebar-file-tree')
  const journal = sidebar.getByRole('button', { name: /Journal \d+$/ })
  await expect(sidebar.getByTitle('planner.md')).toHaveClass(/selected/)
  await expect(sidebar.getByTitle('planner-completed.md')).toBeVisible()
  await expect(page.getByRole('row', { name: /Canonical Today task/ })).toBeVisible()
  await journal.click()
  await expect(journal.locator('.folder-count')).toHaveText('2')
  await expect(sidebar.getByRole('button', { name: /task-17\.md/ })).toBeVisible()
  await expect(sidebar.getByRole('button', { name: /task-23\.md/ })).toBeVisible()
  await expect(sidebar.getByRole('button', { name: /task-42\.md/ })).toHaveCount(0)
  for (const name of alternates) await expect(sidebar.getByTitle(name, { exact: true })).toHaveCount(0)
  await expect(sidebar.getByRole('button', { name: /Career/ })).toHaveCount(0)

  const completedJournals = sidebar.getByRole('button', { name: /Completed journals 1$/ })
  await completedJournals.click()
  await sidebar.getByRole('button', { name: /task-42\.md/ }).click()
  await expect(page.getByText('Archived journal')).toBeVisible()

  const normalSettings = await settings(page)
  await expect(normalSettings).not.toContainText('Clean up')
  await expect(normalSettings.getByLabel('Show technical files in the sidebar')).toHaveCount(0)
  await normalSettings.locator('.settings-dialog-close').click()

  await openSupport(page)
  const dialog = await settings(page)
  await dialog.getByLabel('Show technical files in the sidebar').check()
  await dialog.locator('.settings-dialog-close').click()
  for (const name of alternates) await expect(sidebar.getByTitle(name, { exact: true })).toBeVisible()
  await journal.click()
  await expect(sidebar.getByRole('button', { name: /task-42\.md/ })).toBeVisible()
  await sidebar.getByTitle('planner-rave.md', { exact: true }).click()
  await expect(page.getByText('Read-only alternate board')).toBeVisible()
  await expect(page.locator('.markdown-editor')).not.toBeEditable()
  await expect(page.locator('.markdown-editor')).toHaveValue('# Alternate board: planner-rave.md')

  await page.getByRole('link', { name: '📄 Docs' }).click()
  await expect(page).toHaveURL(/\/docs\.html$/)
})

test('support route: sidebar clutter toggle is reversible and cleanup requires a recovery download and confirmation', async ({ page }) => {
  await openPlanner(page)
  await writeFile(page, '.playwright-mcp/snapshot.md', '# Tool output')
  await writeFile(page, 'planner.md.bak-123', '# Old plan')
  await writeFile(page, 'journal/task-1.md', '# Keep this journal')
  await writeFile(page, 'sync-conflicts/journal/task-1.md.123.md', '# Keep this recovered version')
  await openSupport(page)
  await expect(page.locator('.sidebar-file-tree')).not.toContainText('.playwright-mcp')
  const dialog = await settings(page)
  await dialog.getByLabel('Show technical files in the sidebar').check()
  await expect(page.locator('.sidebar-file-tree')).toContainText('.playwright-mcp')
  await dialog.getByLabel('Show technical files in the sidebar').uncheck()
  await dialog.getByRole('button', { name: 'Review cleanup candidates' }).click()
  await expect(dialog.getByText('2 candidate files.', { exact: false })).toBeVisible()
  await dialog.getByRole('button', { name: 'Select all candidates' }).click()
  const remove = dialog.getByRole('button', { name: 'Delete selected files' })
  await expect(remove).toBeDisabled()
  const downloaded = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Download selected files for recovery' }).click()
  const download = await downloaded
  const stream = await download.createReadStream()
  let text = ''
  for await (const chunk of stream) text += chunk.toString()
  expect(JSON.parse(text).files).toEqual({
    '.playwright-mcp/snapshot.md': '# Tool output',
    'planner.md.bak-123': '# Old plan',
  })
  await remove.click()
  const confirmDelete = dialog.getByRole('alertdialog', { name: 'Confirm deletion' })
  await confirmDelete.getByRole('button', { name: 'Cancel' }).click()
  await expect(confirmDelete).toBeHidden()
  expect(await readFile(page, '.playwright-mcp/snapshot.md')).toBe('# Tool output')
  await remove.click()
  await confirmDelete.getByRole('button', { name: 'Delete 2 files' }).click()
  await expect(dialog.getByRole('status')).toHaveText('Selected files deleted locally. Wait for backup to finish before resetting so the deletions reach the cloud.')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  expect(await readFile(page, '.playwright-mcp/snapshot.md')).toBeNull()
  expect(await readFile(page, 'planner.md.bak-123')).toBeNull()
  expect(await readFile(page, 'journal/task-1.md')).toBe('# Keep this journal')
  expect(await readFile(page, 'sync-conflicts/journal/task-1.md.123.md')).toBe('# Keep this recovered version')
})

test('reset refuses other tabs, then clears browser files and sign-in state without remote deletion', async ({ page, context }) => {
  await openPlanner(page)
  await writeFile(page, 'journal/task-1.md', '# Unsynced journal')
  await openSupport(page)
  const other = await context.newPage()
  await openPlanner(other)
  const dialog = await settings(page)
  await dialog.getByRole('button', { name: 'Reset & sign out' }).click()
  await dialog.getByRole('alertdialog', { name: 'Confirm reset' }).getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeVisible()
  expect(await readFile(page, 'journal/task-1.md')).toBe('# Unsynced journal')
  await dialog.getByRole('button', { name: 'Reset & sign out' }).click()
  await dialog.getByRole('button', { name: 'Reset this browser now' }).click()
  await expect(page.getByRole('status')).toContainText('Close other Planner')
  const reset = page.getByRole('button', { name: 'Retry reset' })
  expect(await readFile(page, 'journal/task-1.md')).toBe('# Unsynced journal')
  await other.close()
  await page.evaluate(async () => {
    localStorage.setItem('folder-sync:intended-providers', '["onedrive","google-drive"]')
    localStorage.setItem('gd_token', 'test-legacy-token')
    sessionStorage.setItem('google-drive_state', 'test-oauth-state')
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('folder-sync')
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction('tokens', 'readwrite')
        tx.objectStore('tokens').put({ accessToken: 'test-token', expiresAt: Date.now() + 3600000 }, 'onedrive')
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => { db.close(); reject(tx.error) }
      }
      request.onerror = () => reject(request.error)
    })
  })
  const remoteRequests = []
  page.on('request', request => {
    if (/graph.microsoft.com|googleapis.com/.test(request.url())) remoteRequests.push(request.method())
  })
  await reset.click()
  await waitForBoard(page)
  expect(await listFiles(page)).not.toContain('journal/task-1.md')
  expect(await page.evaluate(() => ({
    intended: localStorage.getItem('folder-sync:intended-providers'),
    legacy: localStorage.getItem('gd_token'),
    state: sessionStorage.getItem('google-drive_state'),
    marker: localStorage.getItem('planner.reset-in-progress'),
  }))).toEqual({ intended: null, legacy: null, state: null, marker: null })
  const current = await settings(page)
  await expect(current.locator('.sync-target-card', { hasText: 'OneDrive' })).toContainText('Not backed up')
  await expect(current.locator('.sync-target-card', { hasText: 'Google Drive' })).toContainText('Not backed up')
  expect(remoteRequests).toEqual([])
})

test('reset works when legacy files have filled the real browser localStorage quota', async ({ page }) => {
  await openPlanner(page)
  await writeFile(page, 'journal/task-9.md', '# Local journal')
  await openSupport(page)
  const dialog = await settings(page)
  const error = await page.evaluate(() => {
    const key = 'fp-file:legacy.md'
    const used = Object.keys(localStorage).reduce((sum, k) => sum + k.length + localStorage.getItem(k).length, 0)
    localStorage.setItem(key, 'x'.repeat(5 * 1024 * 1024 - used - key.length - 8))
    try { localStorage.setItem('planner.reset-in-progress', '1'); return null }
    catch (error) { return error.name }
  })
  expect(error).toBe('QuotaExceededError')
  const resetPageLoaded = page.waitForRequest(request => request.isNavigationRequest() && request.url().endsWith('/reset.html'))
  const returnedToPlanner = page.waitForEvent('framenavigated', frame => frame === page.mainFrame() && new URL(frame.url()).pathname === '/')
  await dialog.getByRole('button', { name: 'Reset & sign out' }).click()
  await dialog.getByRole('button', { name: 'Reset this browser now' }).click()
  await resetPageLoaded
  await returnedToPlanner
  await waitForBoard(page)
  expect(await readFile(page, 'journal/task-9.md')).toBeNull()
  expect(await page.evaluate(() => localStorage.getItem('fp-file:legacy.md'))).toBeNull()
})

test('reset page confirms in the page, never with a native dialog, and leaves the planner signed out (#875)', async ({ page }) => {
  const nativeDialogs = []
  page.on('dialog', dialog => { nativeDialogs.push(dialog.message()); dialog.dismiss() })
  await openPlanner(page)
  await writeFile(page, 'journal/task-3.md', '# Local journal')
  await page.goto('/reset.html')
  await page.getByRole('button', { name: 'Reset & sign out' }).click()
  await expect(page.getByRole('status')).toContainText('Reset Planner and sign out?')
  expect(await readFile(page, 'journal/task-3.md')).toBe('# Local journal')
  await page.getByRole('button', { name: 'Reset this browser now' }).click()
  await waitForBoard(page)
  expect(await readFile(page, 'journal/task-3.md')).toBeNull()
  const current = await settings(page)
  await expect(current.locator('.sync-target-card', { hasText: 'OneDrive' })).toContainText('Not backed up')
  expect(nativeDialogs).toEqual([])
})
