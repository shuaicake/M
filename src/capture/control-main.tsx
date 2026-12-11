import { createRoot } from 'react-dom/client'
import { Control } from './control'

const container = document.getElementById('root')
if (container) createRoot(container).render(<Control />)
