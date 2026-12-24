import { useEffect, useRef, useState } from 'react'
import { normalizeQuery } from '../boardSearch.js'

export default function TaskPicker({ tasks, selected, onSelect }) {
  const [editing, setEditing] = useState(false)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const highlighted = useRef(null)
  const term = normalizeQuery(query)
  const id = term.replace(/^#/, '')
  const matches = id
    ? tasks.filter(task => `#${task.id} ${task.title}`.toLowerCase().includes(term))
      .sort((a, b) => Number(b.id === id) - Number(a.id === id)).slice(0, 30)
    : []

  useEffect(() => {
    highlighted.current?.scrollIntoView({ block: 'nearest' })
  }, [index, term])

  function dismiss() {
    setQuery('')
    setEditing(false)
  }

  function choose(task) {
    onSelect(task)
    dismiss()
  }

  function handleKey(event) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      dismiss()
    } else if (matches.length && event.key === 'Enter') {
      event.preventDefault()
      choose(matches[index])
    } else if (matches.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const step = event.key === 'ArrowDown' ? 1 : -1
      setIndex((index + step + matches.length) % matches.length)
    }
  }

  if (!tasks.length) return <p>No active tasks. <a href="/">Add a task in Planner</a> to start focusing.</p>

  if (selected && !editing) return <div className="focus-selection">
    <p className="focus-selected">#{selected.id} · {selected.title}</p>
    <button type="button" onClick={() => setEditing(true)}>Change task</button>
  </div>

  return <>
    <input type="search" role="combobox" autoComplete="off" autoFocus={editing} aria-label="Search your tasks"
      placeholder="Choose a task by name or ID…" value={query} aria-autocomplete="list"
      aria-expanded={matches.length > 0} aria-controls={matches.length ? 'focus-options' : undefined}
      aria-activedescendant={matches.length ? `focus-option-${index}` : undefined}
      onChange={event => { setQuery(event.target.value); setIndex(0) }}
      onKeyDown={handleKey} onBlur={dismiss} />
    {matches.length > 0 && <div id="focus-options" className="focus-task-list" role="listbox"
      aria-label="Choose a task" onMouseDown={event => event.preventDefault()}>
      {matches.map((task, i) => <button key={`${task.section}-${task.id}`} type="button"
        role="option" tabIndex={-1} id={`focus-option-${i}`} aria-selected={index === i}
        ref={index === i ? highlighted : null} onClick={() => choose(task)}>
        <span>#{task.id} · {task.title}</span><small>{task.section}</small>
      </button>)}
    </div>}
    {id && !matches.length && <p role="status">No matching tasks.</p>}
  </>
}
