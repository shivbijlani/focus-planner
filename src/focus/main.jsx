import '#planner/storage-bootstrap'
import '../registerAppShell.js'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { DefaultHostProvider } from '#planner/host-provider'
import { RESET_KEY } from '../storage/reset.js'
import FocusApp from './FocusApp.jsx'
import './focus.css'

if (localStorage.getItem(RESET_KEY)) {
  window.location.replace(`${import.meta.env.BASE_URL}reset.html`)
} else {
  createRoot(document.getElementById('root')).render(
    <StrictMode><DefaultHostProvider><FocusApp /></DefaultHostProvider></StrictMode>,
  )
}
