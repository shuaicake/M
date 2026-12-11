import { installVisualBlockKeepAlive } from './lib/milkdown-visual-keepalive'
installVisualBlockKeepAlive()

import { createRoot } from 'react-dom/client'
import './styles/tokens.css'
import './styles/app.css'
import './styles/editor.css'
import App from './App'
import { installEditorSelectionGuard } from './lib/selection-guard'

installEditorSelectionGuard()

const container = document.getElementById('root')
if (!container) throw new Error('root not found')

createRoot(container).render(<App />)
