import '../lib/bridge/install'
import { createRoot } from 'react-dom/client'
import './pin.css'
import { Pin } from './Pin'

const container = document.getElementById('root')
if (container) createRoot(container).render(<Pin />)
