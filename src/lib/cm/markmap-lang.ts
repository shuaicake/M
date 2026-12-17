import { LanguageDescription } from '@codemirror/language'

/**
 * Markmap 源码本身就是 Markdown：标题 / 列表 / 粗体 / 链接都决定导图结构。
 * 单独注册一个语言描述，让代码块语言栏能搜到 markmap，并用 Markdown 高亮编辑。
 */
export const markmapLanguage = LanguageDescription.of({
  name: 'markmap',
  alias: ['markmap', 'mindmap', '思维导图'],
  load: () => import('@codemirror/lang-markdown').then(({ markdown }) => markdown()),
})
