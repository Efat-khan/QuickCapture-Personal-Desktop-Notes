import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import { ReminderAlert } from './components/ReminderAlert.jsx'

// The reminder pop-up is a second window showing this page with "#reminder-alert" (see electron/main.cjs).
const Root = window.location.hash === '#reminder-alert' ? ReminderAlert : App

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Root />
  </StrictMode>,
)
