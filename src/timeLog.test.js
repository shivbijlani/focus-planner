import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  PENDING_KEY,
  createTimeLogRecorder,
  entryFromSegment,
  formatTimeLog,
  getDeviceId,
  loadTimeLog,
  mergeEntries,
  monthKeyOf,
  parseTimeLog,
  timeLogPath,
} from './timeLog.js'

const task = { id: '70', title: 'Write | the "spec"', priority: '🟡' }
const t0 = new Date(2026, 11, 16, 9, 0, 0).getTime()

function segment(offsetMin, minutes, extra = {}) {
  return {
    phase: 'focus',
    startedAt: t0 + offsetMin * 60000,
    endedAt: t0 + (offsetMin + minutes) * 60000,
    outcome: 'completed',
    ...extra,
  }
}

function memoryStorage(initial = {}) {
  const files = { ...initial }
  return {
    files,
    read: vi.fn(async (path) => files[path] ?? ''),
    write: vi.fn(async (path, content) => { files[path] = content }),
    getFiles: vi.fn(async () => {
      const children = Object.keys(files)
        .filter((path) => path.startsWith('time-log/'))
        .map((path) => ({ name: path.split('/')[1], type: 'file', path }))
      return [
        { name: 'planner.md', type: 'file', path: 'planner.md' },
        { name: 'time-log', type: 'directory', path: 'time-log', children },
      ]
    }),
  }
}

function fakeLocalStorage() {
  const data = new Map()
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
  }
}

describe('time log format', () => {
  it('round-trips entries, including pipes and quotes in the task title', () => {
    const entries = [entryFromSegment(segment(0, 25), task), entryFromSegment(segment(25, 5, { phase: 'break' }), task)]
    const text = formatTimeLog(entries, { month: '2026-12', deviceId: 'a1b2c3d4' })
    expect(text).toContain('fp-time-log@1')
    const parsed = parseTimeLog(text)
    expect(parsed.skipped).toBe(0)
    expect(parsed.entries).toEqual(entries)
    expect(parsed.entries[0]).toMatchObject({ title: 'Write | the "spec"', priority: '🟡', seconds: 1500 })
  })

  it('keeps a title that ends in a backslash intact', () => {
    const entry = entryFromSegment(segment(0, 10), { id: '1', title: 'C:\\temp\\', priority: '' })
    const { entries } = parseTimeLog(formatTimeLog([entry], { month: '2026-12', deviceId: 'a1b2c3d4' }))
    expect(entries[0].title).toBe('C:\\temp\\')
  })

  it('skips rows it cannot read and tolerates extra columns', () => {
    const text = [
      '| Start (UTC) | Secs | Phase | Ended | Task | Title | 🎯 | Future |',
      '|---|---|---|---|---|---|---|---|',
      '| 2026-12-16T15:00:00Z | 600 | focus | completed | 5 | Ok | 🔴 | x |',
      '| not a date | 600 | focus | completed | 5 | Bad | 🔴 | x |',
      '| 2026-12-16T16:00:00Z | 0 | focus | completed | 5 | Zero | 🔴 | x |',
      '| 2026-12-16T17:00:00Z | 60 | nap | completed | 5 | Phase | 🔴 | x |',
    ].join('\n')
    const { entries, skipped } = parseTimeLog(text)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ taskId: '5', title: 'Ok', seconds: 600 })
    expect(skipped).toBe(3)
  })

  it('merges duplicate stretches keeping the longest and sorts by start', () => {
    const a = entryFromSegment(segment(30, 10), task)
    const b = entryFromSegment(segment(0, 10), task)
    const longer = { ...a, seconds: a.seconds + 60 }
    const merged = mergeEntries([a, b], [longer])
    expect(merged.map((e) => e.startedAt)).toEqual([b.startedAt, a.startedAt])
    expect(merged[1].seconds).toBe(longer.seconds)
  })

  it('files an entry under the local month it started in', () => {
    expect(monthKeyOf(new Date(2026, 0, 31, 23, 59).getTime())).toBe('2026-01')
    expect(timeLogPath('2026-12', 'a1b2c3d4')).toBe('time-log/2026-12.a1b2c3d4.md')
  })
})

describe('device id', () => {
  it('is generated once and reused', () => {
    const ls = fakeLocalStorage()
    const id = getDeviceId(ls)
    expect(id).toMatch(/^[0-9a-f]{8}$/)
    expect(getDeviceId(ls)).toBe(id)
  })
})

describe('recorder', () => {
  let ls
  beforeEach(() => { ls = fakeLocalStorage() })

  it('writes the device file and clears the pending queue', async () => {
    const storage = memoryStorage()
    const recorder = createTimeLogRecorder({ storage, deviceId: 'a1b2c3d4', localStorage: ls, locks: null })
    await recorder.record([segment(0, 25)], task)
    const path = 'time-log/2026-12.a1b2c3d4.md'
    expect(parseTimeLog(storage.files[path]).entries).toHaveLength(1)
    expect(ls.getItem(PENDING_KEY)).toBeNull()
  })

  it('appends to what is already in the file without duplicating', async () => {
    const storage = memoryStorage()
    const recorder = createTimeLogRecorder({ storage, deviceId: 'a1b2c3d4', localStorage: ls, locks: null })
    await recorder.record([segment(0, 25)], task)
    await recorder.record([segment(0, 25), segment(30, 25)], task)
    expect(parseTimeLog(storage.files['time-log/2026-12.a1b2c3d4.md']).entries).toHaveLength(2)
  })

  it('serializes overlapping records so none overwrite each other', async () => {
    const storage = memoryStorage()
    const recorder = createTimeLogRecorder({ storage, deviceId: 'a1b2c3d4', localStorage: ls, locks: null })
    await Promise.all([0, 30, 60, 90].map((offset) => recorder.record([segment(offset, 25)], task)))
    expect(parseTimeLog(storage.files['time-log/2026-12.a1b2c3d4.md']).entries).toHaveLength(4)
  })

  it('keeps entries queued when the write fails and saves them on the next flush', async () => {
    const storage = memoryStorage()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    storage.write.mockRejectedValueOnce(new Error('disk full'))
    const recorder = createTimeLogRecorder({ storage, deviceId: 'a1b2c3d4', localStorage: ls, locks: null })
    expect(await recorder.record([segment(0, 25)], task)).toBe(false)
    expect(JSON.parse(ls.getItem(PENDING_KEY))).toHaveLength(1)
    expect(await recorder.flushPending()).toBe(true)
    expect(ls.getItem(PENDING_KEY)).toBeNull()
    expect(parseTimeLog(storage.files['time-log/2026-12.a1b2c3d4.md']).entries).toHaveLength(1)
    warn.mockRestore()
  })

  it('does not overwrite the file when it cannot be read first', async () => {
    const storage = memoryStorage()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    storage.read.mockRejectedValueOnce(new Error('offline'))
    const recorder = createTimeLogRecorder({ storage, deviceId: 'a1b2c3d4', localStorage: ls, locks: null })
    await recorder.record([segment(0, 25)], task)
    expect(storage.write).not.toHaveBeenCalled()
    expect(JSON.parse(ls.getItem(PENDING_KEY))).toHaveLength(1)
    warn.mockRestore()
  })

  it('treats a missing file as empty on providers that throw NotFoundError', async () => {
    const storage = memoryStorage()
    const notFound = Object.assign(new Error('missing'), { name: 'NotFoundError' })
    storage.read.mockRejectedValueOnce(notFound)
    const recorder = createTimeLogRecorder({ storage, deviceId: 'a1b2c3d4', localStorage: ls, locks: null })
    expect(await recorder.record([segment(0, 25)], task)).toBe(true)
    expect(parseTimeLog(storage.files['time-log/2026-12.a1b2c3d4.md']).entries).toHaveLength(1)
  })

  it('files entries from different months into separate files', async () => {
    const storage = memoryStorage()
    const recorder = createTimeLogRecorder({ storage, deviceId: 'a1b2c3d4', localStorage: ls, locks: null })
    const november = { phase: 'focus', startedAt: new Date(2026, 10, 30, 23, 0).getTime(), endedAt: new Date(2026, 10, 30, 23, 25).getTime(), outcome: 'completed' }
    await recorder.record([november, segment(0, 25)], task)
    expect(Object.keys(storage.files).sort()).toEqual([
      'time-log/2026-11.a1b2c3d4.md',
      'time-log/2026-12.a1b2c3d4.md',
    ])
  })
})

describe('loadTimeLog', () => {
  it('merges every device and only reads months that touch the range', async () => {
    const entry = entryFromSegment(segment(0, 25), task)
    const storage = memoryStorage({
      'time-log/2026-12.a1b2c3d4.md': formatTimeLog([entry], { month: '2026-12', deviceId: 'a1b2c3d4' }),
      'time-log/2026-12.ffffffff.md': formatTimeLog(
        [entry, entryFromSegment(segment(60, 25), task)],
        { month: '2026-12', deviceId: 'ffffffff' },
      ),
      'time-log/2026-06.a1b2c3d4.md': formatTimeLog([], { month: '2026-06', deviceId: 'a1b2c3d4' }),
      'time-log/notes.md': 'ignored',
    })
    const result = await loadTimeLog({ storage, from: new Date(2026, 11, 1).getTime(), to: new Date(2026, 11, 31).getTime() })
    expect(result).toMatchObject({ deviceCount: 2, fileCount: 2, failed: 0, skipped: 0 })
    expect(result.entries).toHaveLength(2)
    expect(storage.read).not.toHaveBeenCalledWith('time-log/2026-06.a1b2c3d4.md')
  })

  it('reports a file it cannot read and still returns the rest', async () => {
    const entry = entryFromSegment(segment(0, 25), task)
    const storage = memoryStorage({
      'time-log/2026-12.a1b2c3d4.md': formatTimeLog([entry], { month: '2026-12', deviceId: 'a1b2c3d4' }),
      'time-log/2026-12.ffffffff.md': 'x',
    })
    storage.read.mockImplementation(async (path) => {
      if (path.includes('ffffffff')) throw new Error('boom')
      return storage.files[path]
    })
    const result = await loadTimeLog({ storage })
    expect(result.failed).toBe(1)
    expect(result.entries).toHaveLength(1)
  })

  it('returns an empty history when there is no time-log folder', async () => {
    const storage = { getFiles: async () => [{ name: 'planner.md', type: 'file', path: 'planner.md' }], read: vi.fn() }
    expect(await loadTimeLog({ storage })).toMatchObject({ entries: [], fileCount: 0, deviceCount: 0 })
  })
})
