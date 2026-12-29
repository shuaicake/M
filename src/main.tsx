// 必须最先执行：给 window.m 装上原生桥，晚一步整棵树会退化成浏览器 mock
import './lib/bridge/install'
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
