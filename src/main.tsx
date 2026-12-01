import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { getPendingVisitorId } from '@/lib/pending-visitor'
import { getSession } from '@/lib/session'

// A returning user is identified by useAuth once their session loads. A fresh
// visitor starts under the id their account will be created with, so sign-up
// does not turn them into a second visitor.
pendo.initialize({
  visitor: {
    id: getSession() ? '' : getPendingVisitorId(),
  },
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
