/**
 * 可视代码块的应用入口：先注册各渲染器，再向组件统一导出公共能力。
 * 组件只需要引用这里，不必知道 Mermaid / Markmap 各自的渲染细节。
 */
import './mermaid'
import './markmap'

export * from './visual-block-runtime'
