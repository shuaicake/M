import { HighlightStyle } from '@codemirror/language'
import { tags } from '@lezer/highlight'

/**
 * 代码块的语法着色。
 * 按 token 类别给色，而不是只覆盖少数几个 tag —— 否则 shell / bash
 * 这类语言里的变量、操作符、内建命令会全部落到默认色，看起来像没高亮。
 *
 * 这里给每组 tag 指定固定的 class（.m-tk-*），对应的 CSS 写在 app.css。
 * 不用 HighlightStyle 自己生成的匿名类：那套规则依赖 CodeMirror 运行时往
 * document.head 注入 <style>，在 Tauri/WebView2 里可能不生效（表现为
 * span 有类名却算不出颜色、整块白字）。静态类名 + 静态 CSS 不受影响。
 */
export const codeHighlight = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.definitionKeyword],
    class: 'm-tk-keyword',
  },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape], class: 'm-tk-string' },
  { tag: [tags.number, tags.integer, tags.float], class: 'm-tk-number' },
  { tag: [tags.bool, tags.null, tags.atom], class: 'm-tk-constant' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], class: 'm-tk-comment' },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.standard(tags.variableName)],
    class: 'm-tk-function',
  },
  { tag: [tags.definition(tags.variableName), tags.definition(tags.propertyName)], class: 'm-tk-def' },
  { tag: [tags.variableName, tags.name, tags.special(tags.name), tags.macroName], class: 'm-tk-constant' },
  { tag: [tags.propertyName, tags.attributeName], class: 'm-tk-property' },
  { tag: [tags.typeName, tags.className, tags.namespace], class: 'm-tk-type' },
  { tag: tags.tagName, class: 'm-tk-keyword' },
  { tag: [tags.operator, tags.punctuation, tags.bracket, tags.separator], class: 'm-tk-operator' },
  { tag: [tags.meta, tags.processingInstruction, tags.annotation, tags.modifier], class: 'm-tk-meta' },
  { tag: tags.invalid, class: 'm-tk-invalid' },
])

/** 固定类名集合：这些类在 app.css 里有静态规则，不依赖 CM 运行时注入的匿名样式 */
export const CODE_HIGHLIGHT_CLASSES =
  'm-tk-keyword m-tk-string m-tk-number m-tk-constant m-tk-comment m-tk-function m-tk-def m-tk-property m-tk-type m-tk-operator m-tk-meta m-tk-invalid'
