import '../lib/bridge/install'
import { Component, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import './capture.css'
import { Overlay } from './Overlay'

class Guard extends Component<{ children: ReactNode }, { error: string }> {
  state = { error: '' }
  static getDerivedStateFromError(error: unknown) {
    const text = error instanceof Error ? error.message : String(error)
    return { error: text || '截图界面出错' }
  }
  render() {
    if (this.state.error) {
      return (
        <div className="cap-root">
          <div className="cap-fatal">
            <p>{this.state.error}</p>
            <button type="button" onClick={() => void window.m?.capture.close()}>
              关闭截图
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

const container = document.getElementById('root')
if (container) {
  createRoot(container).render(
    <Guard>
      <Overlay />
    </Guard>
  )
}
