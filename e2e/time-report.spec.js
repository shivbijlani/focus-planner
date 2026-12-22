// Time report: the focus-timer history that lives in time-log/*.md. Per-device files are seeded
// straight into Browser Storage, exactly where the sync engine puts files from another device.
import { test, expect } from '@playwright/test'
import { seedPlan, planWith, listFiles } from './helpers.js'
import { entryFromSegment, formatTimeLog } from '../src/timeLog.js'

const PLAN = planWith({ today: ['| 468 | 🟡 | Write the spec | - | 2026-09-02 | |'] })

function utc(daysAgo, hour) {
  const d = new Date()
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysAgo, hour)
}

function logFile(deviceId, segments) {
  const entries = segments.map(([startedAt, minutes, phase, task]) => entryFromSegment(
    { phase, startedAt, endedAt: startedAt + minutes * 60000, outcome: 'completed' },
    task,
  ))
  const month = new Date(entries[0].startedAt).toISOString().slice(0, 7)
  return { [`time-log/${month}.${deviceId}.md`]: formatTimeLog(entries, { month, deviceId }) }
}

const spec = { id: '468', title: 'Write the spec', priority: '🟡' }
const review = { id: '469', title: 'Review the PRs', priority: '🔴' }

test('Time report merges every device and keeps the log out of the sidebar', async ({ page }) => {
  await seedPlan(page, PLAN, {
    ...logFile('a1b2c3d4', [[utc(0, 9), 25, 'focus', spec], [utc(0, 9) + 25 * 60000, 5, 'break', spec]]),
    // A different device in the same month, so both files are read and merged.
    ...logFile('b2c3d4e5', [[utc(0, 14), 50, 'focus', review]]),
  })

  expect(await listFiles(page)).toEqual(expect.arrayContaining([expect.stringMatching(/^time-log\//)]))
  await expect(page.getByRole('button', { name: /time-log/ })).toHaveCount(0)

  await page.getByRole('button', { name: 'Time report' }).click()
  await expect(page.getByRole('heading', { name: 'Time report' })).toBeVisible()
  await expect(page.getByText('Focused 1h 15m across 1 day on 2 tasks.')).toBeVisible()
  await expect(page.getByRole('row', { name: /Review the PRs/ })).toContainText('50m')
  await expect(page.getByRole('row', { name: /Write the spec/ })).toContainText('25m')
  await expect(page.getByText('2 files from 2 devices read')).toBeVisible()

  await page.getByRole('button', { name: 'Today', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Today', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('Focused 1h 15m today on 2 tasks.')).toBeVisible()

  await page.getByRole('button', { name: 'planner.md' }).first().click()
  await expect(page.getByTestId('task-section-Today')).toBeVisible()
})

test('Time report explains how to start when nothing has been recorded', async ({ page }) => {
  await seedPlan(page, PLAN)
  await page.getByRole('button', { name: 'Time report' }).click()
  await expect(page.getByText('No timer time in this range.')).toBeVisible()
  await page.getByRole('button', { name: 'Show all time' }).click()
  await expect(page.getByText('No timer time recorded yet.')).toBeVisible()
})
