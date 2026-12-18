// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import Library from './Library.jsx'

vi.mock('./docsStore.js', () => ({
  loadReviewSummary: vi.fn().mockResolvedValue({}),
  draftCount: () => 0,
}))

afterEach(() => {
  cleanup()
  sessionStorage.clear()
})

const props = {
  draftScope: { accountId: 'test', sourceId: 'test' },
  onOpenDoc: vi.fn(),
  plannerHref: '/planner/',
}

describe('Docs library storage guidance', () => {
  it.each([null, { docs: {} }])('offers storage recovery for an absent or empty index', (index) => {
    render(<Library {...props} index={index} />)
    expect(screen.getByText(/Storage may be disconnected/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Open Focus Planner to connect or sign in' }).getAttribute('href')).toBe('/planner/')
    expect(screen.queryByText(/Nothing needs you/)).toBeNull()
  })

  it('does not suggest a storage problem when filters hide indexed documents', () => {
    render(<Library {...props} index={{ docs: { 'd-test': { title: 'A document', rev: 1 } } }} />)
    fireEvent.click(screen.getByRole('tab', { name: 'All' }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'missing' } })
    expect(screen.getByText('No documents match.')).toBeTruthy()
    expect(screen.queryByText(/Storage may be disconnected/)).toBeNull()
  })
})
