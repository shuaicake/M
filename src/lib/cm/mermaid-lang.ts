import { LanguageDescription, LanguageSupport, StreamLanguage } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { tags } from '@lezer/highlight'

const MERMAID_KEYWORDS = new Set([
  'flowchart',
  'graph',
  'subgraph',
  'end',
  'sequenceDiagram',
  'participant',
  'actor',
  'as',
  'classDiagram',
  'stateDiagram',
  'stateDiagram-v2',
  'erDiagram',
  'gantt',
  'pie',
  'journey',
  'gitGraph',
  'mindmap',
  'timeline',
  'quadrantChart',
  'title',
  'direction',
  'TB',
  'TD',
  'BT',
  'RL',
  'LR',
  'linkStyle',
  'style',
  'classDef',
  'class',
  'click',
  'note',
  'activate',
  'deactivate',
  'autonumber',
  'loop',
  'alt',
  'else',
  'opt',
  'par',
  'rect',
  'section',
  'and',
  'or',
])

const ARROW =
  /^(?:-->|---|-.->|==>|--o|--x|-.-x?|--\)|--\(|x-->|o-->|<-->|<-->|---o|---x|\|--\|>)/

const mermaidStreamLanguage = StreamLanguage.define({
  token(stream) {
    if (stream.sol() && stream.match('%%')) {
      stream.skipToEnd()
      return 'comment'
    }
    if (stream.eatSpace()) return null
    if (stream.match(ARROW)) return 'operator'
    if (stream.match(/["']/)) {
      const quote = stream.current()
      while (!stream.eol()) {
        if (stream.next() === quote) break
      }
      return 'string'
    }
    if (stream.match(/[\w-]+/)) {
      if (MERMAID_KEYWORDS.has(stream.current())) return 'keyword'
      return 'name'
    }
    stream.next()
    return null
  },
  tokenTable: {
    comment: tags.lineComment,
    keyword: tags.keyword,
    operator: tags.operator,
    string: tags.string,
    name: tags.variableName,
  },
})

const mermaidCommentData = EditorState.languageData.of(() => [{ commentTokens: { line: '%%' } }])

export const mermaidLanguage = LanguageDescription.of({
  name: 'mermaid',
  alias: ['mmd', 'diagram', '流程图'],
  extensions: ['mmd'],
  support: new LanguageSupport(mermaidStreamLanguage, [mermaidCommentData]),
})