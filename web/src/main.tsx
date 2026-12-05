import '@fontsource/barlow/latin-400.css'
import '@fontsource/barlow/latin-500.css'
import '@fontsource/barlow/latin-600.css'
import '@fontsource/barlow-semi-condensed/latin-600.css'
import '@fontsource/barlow-semi-condensed/latin-700.css'
import './styles.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from './App'
import { createQueryClient } from './api/queries'

// Request every face at start: a face first needed by text that appears later, such as a
// notice in bold, would otherwise load only then and reflow that text.
for (const face of [
  '400 1em Barlow',
  '500 1em Barlow',
  '600 1em Barlow',
  '600 1em "Barlow Semi Condensed"',
  '700 1em "Barlow Semi Condensed"',
]) {
  void document.fonts.load(face)
}

const root = document.getElementById('root')
if (!root) {
  throw new Error('root element missing')
}

createRoot(root).render(
  <StrictMode>
    <App client={createQueryClient()} />
  </StrictMode>,
)
