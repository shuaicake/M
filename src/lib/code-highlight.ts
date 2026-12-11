import { HighlightStyle } from '@codemirror/language'
import { tags } from '@lezer/highlight'

/**
 * 代码块的语法着色。
 * 按 token 类别给色，而不是只覆盖少数几个 tag —— 否则 shell / bash
 * 这类语言里的变量、操作符、内建命令会全部落到默认色，看起来像没高亮。
 */
export const codeHighlight = HighlightStyle.define([
  {
    tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.definitionKeyword],
    color: 'var(--syntax-keyword)',
    fontWeight: '600',
  },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape], color: 'var(--syntax-string)' },
  { tag: [tags.number, tags.integer, tags.float], color: 'var(--syntax-number)' },
  { tag: [tags.bool, tags.null, tags.atom], color: 'var(--syntax-constant)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: 'var(--syntax-comment)', fontStyle: 'italic' },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.standard(tags.variableName)],
    color: 'var(--syntax-function)',
  },
  { tag: [tags.definition(tags.variableName), tags.definition(tags.propertyName)], color: 'var(--syntax-constant)', fontWeight: '600' },
  { tag: [tags.variableName, tags.name, tags.special(tags.name), tags.macroName], color: 'var(--syntax-constant)' },
  { tag: [tags.propertyName, tags.attributeName], color: 'var(--syntax-property)' },
  { tag: [tags.typeName, tags.className, tags.namespace], color: 'var(--syntax-type)' },
  { tag: tags.tagName, color: 'var(--syntax-keyword)' },
  { tag: [tags.operator, tags.punctuation, tags.bracket, tags.separator], color: 'var(--syntax-operator)' },
  { tag: [tags.meta, tags.processingInstruction, tags.annotation, tags.modifier], color: 'var(--text-3)' },
  { tag: tags.invalid, color: 'var(--danger)' },
])
