import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react'

export type EditorAction =
  | 'cut'
  | 'copy'
  | 'paste'
  | 'delete'
  | 'copy-md'
  | 'copy-plain'
  | 'paste-plain'
  | 'paste-md'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'link'
  | 'quote'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'select-all'
  | 'undo'
  | 'redo'
  | 'toggle-comment'
  | 'paragraph'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'codeblock'
  | 'table'
  | 'hr'
  | 'image'
  | 'video'
  | 'mermaid'
  | 'math-inline'
  | 'math-block'

type IconName =
  | 'cut'
  | 'copy'
  | 'paste'
  | 'trash'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'link'
  | 'quote'
  | 'bullet'
  | 'ordered'
  | 'task'
  | 'math'
  | 'clip-more'
  | 'turn'
  | 'insert'
  | 'chevron'

interface TileItem {
  label: string
  action: EditorAction
  icon: IconName
  hint?: string
  danger?: boolean
}

interface ListItem {
  label: string
  action: EditorAction
  hint?: string
  level?: number
}

interface Props {
  x: number
  y: number
  active?: EditorAction[]
  mode?: 'doc' | 'code'
  onClose: () => void
  onAction: (action: EditorAction) => void
}

const CLIP_TILES: TileItem[] = [
  { label: '剪切', action: 'cut', icon: 'cut', hint: 'Ctrl+X' },
  { label: '复制', action: 'copy', icon: 'copy', hint: 'Ctrl+C' },
  { label: '粘贴', action: 'paste', icon: 'paste', hint: 'Ctrl+V' },
  { label: '删除', action: 'delete', icon: 'trash', danger: true },
]

const CLIP_MORE: ListItem[] = [
  { label: '复制为 Markdown', action: 'copy-md', hint: 'Ctrl+Shift+C' },
  { label: '复制为纯文本', action: 'copy-plain' },
  { label: '粘贴为 Markdown', action: 'paste-md', hint: 'Ctrl+Shift+V' },
  { label: '粘贴为纯文本', action: 'paste-plain' },
]

const FORMAT_TILES: TileItem[] = [
  { label: '加粗', action: 'bold', icon: 'bold', hint: 'Ctrl+B' },
  { label: '斜体', action: 'italic', icon: 'italic', hint: 'Ctrl+I' },
  { label: '删除线', action: 'strike', icon: 'strike' },
  { label: '行内代码', action: 'code', icon: 'code', hint: 'Ctrl+Shift+`' },
  { label: '链接', action: 'link', icon: 'link' },
  { label: '引用', action: 'quote', icon: 'quote' },
  { label: '有序列表', action: 'ordered', icon: 'ordered' },
  { label: '无序列表', action: 'bullet', icon: 'bullet' },
  { label: '任务列表', action: 'task', icon: 'task' },
  { label: '行内公式', action: 'math-inline', icon: 'math' },
]

const TURN: ListItem[] = [
  { label: '正文', action: 'paragraph' },
  { label: '标题 1', action: 'h1', level: 1 },
  { label: '标题 2', action: 'h2', level: 2 },
  { label: '标题 3', action: 'h3', level: 3 },
  { label: '标题 4', action: 'h4', level: 4 },
  { label: '标题 5', action: 'h5', level: 5 },
  { label: '标题 6', action: 'h6', level: 6 },
  { label: '代码块', action: 'codeblock', hint: 'Ctrl+Shift+K' },
]

const INSERT: ListItem[] = [
  { label: '分割线', action: 'hr' },
  { label: '表格', action: 'table' },
  { label: '图片', action: 'image' },
  { label: '视频', action: 'video' },
  { label: '行内公式', action: 'math-inline' },
  { label: '公式块', action: 'math-block' },
  { label: '流程图', action: 'mermaid' },
]

const CODE_ROWS: ListItem[] = [
  { label: '全选', action: 'select-all', hint: 'Ctrl+A' },
  { label: '撤销', action: 'undo', hint: 'Ctrl+Z' },
  { label: '重做', action: 'redo', hint: 'Ctrl+Shift+Z' },
  { label: '切换注释', action: 'toggle-comment', hint: 'Ctrl+/' },
]

/** 与 Milkdown Crepe 顶部浮动工具栏保持同一套图标（填充式 SVG path） */
const FILLED_ICON_PATHS: Partial<Record<IconName, string>> = {
  bold: 'M8.85758 18.625C8.4358 18.625 8.07715 18.4772 7.78163 18.1817C7.48613 17.8862 7.33838 17.5275 7.33838 17.1058V6.8942C7.33838 6.47242 7.48613 6.11377 7.78163 5.81825C8.07715 5.52275 8.4358 5.375 8.85758 5.375H12.1999C13.2191 5.375 14.1406 5.69231 14.9643 6.32693C15.788 6.96154 16.1999 7.81603 16.1999 8.89038C16.1999 9.63779 16.0194 10.2471 15.6585 10.7183C15.2976 11.1894 14.9088 11.5314 14.4922 11.7442C15.005 11.9211 15.4947 12.2708 15.9614 12.7933C16.428 13.3157 16.6614 14.0192 16.6614 14.9038C16.6614 16.182 16.1902 17.1217 15.2479 17.723C14.3056 18.3243 13.3563 18.625 12.3999 18.625H8.85758ZM9.4883 16.6327H12.3191C13.1063 16.6327 13.6627 16.4141 13.9884 15.9769C14.314 15.5397 14.4768 15.1205 14.4768 14.7192C14.4768 14.3179 14.314 13.8987 13.9884 13.4615C13.6627 13.0243 13.0909 12.8057 12.273 12.8057H9.4883V16.6327ZM9.4883 10.875H12.0826C12.6903 10.875 13.172 10.7013 13.5278 10.3539C13.8836 10.0064 14.0615 9.59037 14.0615 9.10575C14.0615 8.59035 13.8733 8.16918 13.497 7.84225C13.1207 7.51533 12.6595 7.35188 12.1133 7.35188H9.4883V10.875Z',
  italic: 'M6.29811 18.625C6.04505 18.625 5.83115 18.5375 5.65641 18.3626C5.48166 18.1877 5.39429 17.9736 5.39429 17.7203C5.39429 17.467 5.48166 17.2532 5.65641 17.0788C5.83115 16.9045 6.04505 16.8173 6.29811 16.8173H9.21159L12.452 7.18265H9.53851C9.28545 7.18265 9.07155 7.0952 8.89681 6.9203C8.72206 6.7454 8.63469 6.5313 8.63469 6.278C8.63469 6.02472 8.72206 5.81089 8.89681 5.63652C9.07155 5.46217 9.28545 5.375 9.53851 5.375H16.8847C17.1377 5.375 17.3516 5.46245 17.5264 5.63735C17.7011 5.81225 17.7885 6.02634 17.7885 6.27962C17.7885 6.53293 17.7011 6.74676 17.5264 6.92113C17.3516 7.09548 17.1377 7.18265 16.8847 7.18265H14.2789L11.0385 16.8173H13.6443C13.8973 16.8173 14.1112 16.9048 14.286 17.0797C14.4607 17.2546 14.5481 17.4687 14.5481 17.722C14.5481 17.9752 14.4607 18.1891 14.286 18.3634C14.1112 18.5378 13.8973 18.625 13.6443 18.625H6.29811Z',
  strike: 'M3.25 13.7404C3.0375 13.7404 2.85938 13.6684 2.71563 13.5246C2.57188 13.3808 2.5 13.2026 2.5 12.99C2.5 12.7774 2.57188 12.5993 2.71563 12.4558C2.85938 12.3122 3.0375 12.2404 3.25 12.2404H20.75C20.9625 12.2404 21.1406 12.3123 21.2843 12.4561C21.4281 12.5999 21.5 12.7781 21.5 12.9907C21.5 13.2033 21.4281 13.3814 21.2843 13.525C21.1406 13.6686 20.9625 13.7404 20.75 13.7404H3.25ZM10.9423 10.2596V6.62495H6.5673C6.2735 6.62495 6.02377 6.52201 5.8181 6.31613C5.61245 6.11026 5.50963 5.86027 5.50963 5.56615C5.50963 5.27205 5.61245 5.02083 5.8181 4.8125C6.02377 4.60417 6.2735 4.5 6.5673 4.5H17.4423C17.7361 4.5 17.9858 4.60294 18.1915 4.80883C18.3971 5.01471 18.5 5.2647 18.5 5.5588C18.5 5.85292 18.3971 6.10413 18.1915 6.31245C17.9858 6.52078 17.7361 6.62495 17.4423 6.62495H13.0673V10.2596H10.9423ZM10.9423 15.7211H13.0673V18.4423C13.0673 18.7361 12.9643 18.9858 12.7584 19.1915C12.5526 19.3971 12.3026 19.5 12.0085 19.5C11.7144 19.5 11.4631 19.3962 11.2548 19.1887C11.0465 18.9811 10.9423 18.7291 10.9423 18.4327V15.7211Z',
  code: 'M9.4 16.6L4.8 12L9.4 7.4L8 6L2 12L8 18L9.4 16.6ZM14.6 16.6L19.2 12L14.6 7.4L16 6L22 12L16 18L14.6 16.6Z',
  link: 'M17.0385 19.5003V16.5388H14.0769V15.0388H17.0385V12.0773H18.5384V15.0388H21.5V16.5388H18.5384V19.5003H17.0385ZM10.8077 16.5388H7.03845C5.78282 16.5388 4.7125 16.0963 3.8275 15.2114C2.9425 14.3266 2.5 13.2564 2.5 12.0009C2.5 10.7454 2.9425 9.67504 3.8275 8.78979C4.7125 7.90454 5.78282 7.46191 7.03845 7.46191H10.8077V8.96186H7.03845C6.1987 8.96186 5.48235 9.25834 4.8894 9.85129C4.29645 10.4442 3.99998 11.1606 3.99998 12.0003C3.99998 12.8401 4.29645 13.5564 4.8894 14.1494C5.48235 14.7423 6.1987 15.0388 7.03845 15.0388H10.8077V16.5388ZM8.25 12.7503V11.2504H15.75V12.7503H8.25ZM21.5 12.0003H20C20 11.1606 19.7035 10.4442 19.1106 9.85129C18.5176 9.25834 17.8013 8.96186 16.9615 8.96186H13.1923V7.46191H16.9615C18.2171 7.46191 19.2875 7.90441 20.1725 8.78939C21.0575 9.67439 21.5 10.7447 21.5 12.0003Z',
  quote: 'M7.17 17C7.68 17 8.15 16.71 8.37 16.26L9.79 13.42C9.93 13.14 10 12.84 10 12.53V8C10 7.45 9.55 7 9 7H5C4.45 7 4 7.45 4 8V12C4 12.55 4.45 13 5 13H7L5.97 15.06C5.52 15.95 6.17 17 7.17 17ZM17.17 17C17.68 17 18.15 16.71 18.37 16.26L19.79 13.42C19.93 13.14 20 12.84 20 12.53V8C20 7.45 19.55 7 19 7H15C14.45 7 14 7.45 14 8V12C14 12.55 14.45 13 15 13H17L15.97 15.06C15.52 15.95 16.17 17 17.17 17Z',
  bullet: 'M4 10.5C3.17 10.5 2.5 11.17 2.5 12C2.5 12.83 3.17 13.5 4 13.5C4.83 13.5 5.5 12.83 5.5 12C5.5 11.17 4.83 10.5 4 10.5ZM4 4.5C3.17 4.5 2.5 5.17 2.5 6C2.5 6.83 3.17 7.5 4 7.5C4.83 7.5 5.5 6.83 5.5 6C5.5 5.17 4.83 4.5 4 4.5ZM4 16.5C3.17 16.5 2.5 17.18 2.5 18C2.5 18.82 3.18 19.5 4 19.5C4.82 19.5 5.5 18.82 5.5 18C5.5 17.18 4.83 16.5 4 16.5ZM8 19H20C20.55 19 21 18.55 21 18C21 17.45 20.55 17 20 17H8C7.45 17 7 17.45 7 18C7 18.55 7.45 19 8 19ZM8 13H20C20.55 13 21 12.55 21 12C21 11.45 20.55 11 20 11H8C7.45 11 7 11.45 7 12C7 12.55 7.45 13 8 13ZM7 6C7 6.55 7.45 7 8 7H20C20.55 7 21 6.55 21 6C21 5.45 20.55 5 20 5H8C7.45 5 7 5.45 7 6Z',
  ordered: 'M8 7H20C20.55 7 21 6.55 21 6C21 5.45 20.55 5 20 5H8C7.45 5 7 5.45 7 6C7 6.55 7.45 7 8 7ZM20 17H8C7.45 17 7 17.45 7 18C7 18.55 7.45 19 8 19H20C20.55 19 21 18.55 21 18C21 17.45 20.55 17 20 17ZM20 11H8C7.45 11 7 11.45 7 12C7 12.55 7.45 13 8 13H20C20.55 13 21 12.55 21 12C21 11.45 20.55 11 20 11ZM4.5 16H2.5C2.22 16 2 16.22 2 16.5C2 16.78 2.22 17 2.5 17H4V17.5H3.5C3.22 17.5 3 17.72 3 18C3 18.28 3.22 18.5 3.5 18.5H4V19H2.5C2.22 19 2 19.22 2 19.5C2 19.78 2.22 20 2.5 20H4.5C4.78 20 5 19.78 5 19.5V16.5C5 16.22 4.78 16 4.5 16ZM2.5 5H3V7.5C3 7.78 3.22 8 3.5 8C3.78 8 4 7.78 4 7.5V4.5C4 4.22 3.78 4 3.5 4H2.5C2.22 4 2 4.22 2 4.5C2 4.78 2.22 5 2.5 5ZM4.5 10H2.5C2.22 10 2 10.22 2 10.5C2 10.78 2.22 11 2.5 11H3.8L2.12 12.96C2.04 13.05 2 13.17 2 13.28V13.5C2 13.78 2.22 14 2.5 14H4.5C4.78 14 5 13.78 5 13.5C5 13.22 4.78 13 4.5 13H3.2L4.88 11.04C4.96 10.95 5 10.83 5 10.72V10.5C5 10.22 4.78 10 4.5 10Z',
  task: 'M5.66936 16.3389L9.39244 12.6158C9.54115 12.4671 9.71679 12.3937 9.91936 12.3957C10.1219 12.3976 10.2975 12.4761 10.4463 12.6312C10.5847 12.7823 10.654 12.9585 10.654 13.1599C10.654 13.3613 10.5847 13.5363 10.4463 13.6851L6.32704 17.8197C6.14627 18.0004 5.93538 18.0908 5.69436 18.0908C5.45333 18.0908 5.24243 18.0004 5.06166 17.8197L3.01744 15.7754C2.87899 15.637 2.81136 15.4629 2.81456 15.2533C2.81776 15.0437 2.88859 14.8697 3.02706 14.7312C3.16551 14.5928 3.34008 14.5235 3.55076 14.5235C3.76144 14.5235 3.93494 14.5928 4.07126 14.7312L5.66936 16.3389ZM5.66936 8.72359L9.39244 5.00049C9.54115 4.85177 9.71679 4.77838 9.91936 4.78031C10.1219 4.78223 10.2975 4.86075 10.4463 5.01586C10.5847 5.16691 10.654 5.34314 10.654 5.54454C10.654 5.74592 10.5847 5.92097 10.4463 6.06969L6.32704 10.2043C6.14627 10.3851 5.93538 10.4755 5.69436 10.4755C5.45333 10.4755 5.24243 10.3851 5.06166 10.2043L3.01744 8.16009C2.87899 8.02162 2.81136 7.84759 2.81456 7.63799C2.81776 7.42837 2.88859 7.25433 3.02706 7.11586C3.16551 6.97741 3.34008 6.90819 3.55076 6.90819C3.76144 6.90819 3.93494 6.97741 4.07126 7.11586L5.66936 8.72359ZM13.7597 16.5581C13.5472 16.5581 13.3691 16.4862 13.2253 16.3424C13.0816 16.1986 13.0097 16.0204 13.0097 15.8078C13.0097 15.5952 13.0816 15.4171 13.2253 15.2735C13.3691 15.13 13.5472 15.0582 13.7597 15.0582H20.7597C20.9722 15.0582 21.1503 15.1301 21.2941 15.2739C21.4378 15.4177 21.5097 15.5959 21.5097 15.8085C21.5097 16.0211 21.4378 16.1992 21.2941 16.3427C21.1503 16.4863 20.9722 16.5581 20.7597 16.5581H13.7597ZM13.7597 8.94276C13.5472 8.94276 13.3691 8.87085 13.2253 8.72704C13.0816 8.58324 13.0097 8.40504 13.0097 8.19244C13.0097 7.97985 13.0816 7.80177 13.2253 7.65819C13.3691 7.5146 13.5472 7.44281 13.7597 7.44281H20.7597C20.9722 7.44281 21.1503 7.51471 21.2941 7.65851C21.4378 7.80233 21.5097 7.98053 21.5097 8.19311C21.5097 8.40571 21.4378 8.5838 21.2941 8.72739C21.1503 8.87097 20.9722 8.94276 20.7597 8.94276H13.7597Z',
  math: 'M7 19v-.808L13.096 12L7 5.808V5h10v1.25H9.102L14.727 12l-5.625 5.77H17V19z',
}

function EmdIcon({ name }: { name: IconName }) {
  const filled = FILLED_ICON_PATHS[name]
  if (filled) {
    return (
      <svg className="emd__svg" viewBox="0 0 24 24" aria-hidden="true">
        <path fill="currentColor" d={filled} />
      </svg>
    )
  }
  const p = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.65,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  return (
    <svg className="emd__svg" viewBox="0 0 24 24" aria-hidden="true">
      {name === 'cut' ? (
        <>
          <circle {...p} cx="7.2" cy="16.5" r="2.1" />
          <circle {...p} cx="16.8" cy="16.5" r="2.1" />
          <path {...p} d="m8.8 15 9.2-9M15.2 15 6 6" />
        </>
      ) : null}
      {name === 'copy' ? (
        <>
          <rect {...p} x="8.5" y="8.5" width="10" height="10" rx="1.8" />
          <path {...p} d="M15.5 8.5V6.2A1.7 1.7 0 0 0 13.8 4.5H6.2A1.7 1.7 0 0 0 4.5 6.2v7.6c0 .9.8 1.7 1.7 1.7H8.5" />
        </>
      ) : null}
      {name === 'paste' ? (
        <>
          <path {...p} d="M9 4.5h6V7H9z" />
          <rect {...p} x="6.5" y="6.2" width="11" height="13.3" rx="1.8" />
        </>
      ) : null}
      {name === 'trash' ? <path {...p} d="M5 7.5h14M9.5 7.5V5.5h5v2M8.2 7.5l.8 11h6l.8-11" /> : null}
      {name === 'bold' ? (
        <text x="12" y="16.8" textAnchor="middle" fontSize="14.5" fontWeight="700" fill="currentColor" fontFamily="Georgia, serif">
          B
        </text>
      ) : null}
      {name === 'italic' ? (
        <text x="12" y="16.8" textAnchor="middle" fontSize="14.5" fontStyle="italic" fill="currentColor" fontFamily="Georgia, serif">
          I
        </text>
      ) : null}
      {name === 'strike' ? (
        <text x="12" y="16.8" textAnchor="middle" fontSize="14.5" fontWeight="600" fill="currentColor" fontFamily="Georgia, serif">
          S
        </text>
      ) : null}
      {name === 'code' ? <path {...p} d="m9 8-3.5 4L9 16M15 8l3.5 4L15 16" /> : null}
      {name === 'link' ? (
        <path {...p} d="M10.2 13.2a3.6 3.6 0 0 0 5.2.4l1.8-1.8a3.6 3.6 0 0 0-5.1-5.1l-1 1M13.8 10.8a3.6 3.6 0 0 0-5.2-.4l-1.8 1.8a3.6 3.6 0 0 0 5.1 5.1l1-1" />
      ) : null}
      {name === 'quote' ? <path {...p} d="M6.5 16.5c.2-3.6 1.6-5.8 4-6.8M13.5 16.5c.2-3.6 1.6-5.8 4-6.8" /> : null}
      {name === 'bullet' ? <path {...p} d="M9 7h10M9 12h10M9 17h10M5 7h.01M5 12h.01M5 17h.01" /> : null}
      {name === 'ordered' ? <path {...p} d="M10 7h9M10 12h9M10 17h9M4.5 6.2h2.2M5.6 6.2v2.6M4.6 15h2.2L4.6 17.4h2.2" /> : null}
      {name === 'task' ? (
        <>
          <rect {...p} x="5" y="5" width="14" height="14" rx="3" />
          <path {...p} d="m8.5 12 2.3 2.3 4.7-5.2" />
        </>
      ) : null}
      {name === 'math' ? (
        <text x="12" y="16.5" textAnchor="middle" fontSize="13.5" fontWeight="600" fill="currentColor" fontFamily="Georgia, 'Times New Roman', serif">
          ∑
        </text>
      ) : null}
      {name === 'clip-more' ? (
        <>
          <path {...p} d="M7 10h10M7 14h6" />
          <circle {...p} cx="12" cy="6.5" r="2.5" />
        </>
      ) : null}
      {name === 'turn' ? <path {...p} d="M5 6h14M5 12h11M5 18h8" /> : null}
      {name === 'insert' ? <path {...p} d="M12 5v14M5 12h14" /> : null}
      {name === 'chevron' ? <path {...p} d="m10 6 6 6-6 6" /> : null}
    </svg>
  )
}

function Tile({
  item,
  on,
  onPick,
}: {
  item: TileItem
  on: boolean
  onPick: (action: EditorAction) => void
}) {
  return (
    <button
      type="button"
      className={`emd__tile ${on ? 'is-on' : ''} ${item.danger ? 'is-danger' : ''}`}
      title={`${item.label}${item.hint ? ` (${item.hint})` : ''}`}
      aria-label={item.label}
      onClick={() => onPick(item.action)}
    >
      <EmdIcon name={item.icon} />
    </button>
  )
}

function ListRow({
  item,
  on,
  onPick,
}: {
  item: ListItem
  on: boolean
  onPick: (action: EditorAction) => void
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={`emd__row ${on ? 'is-on' : ''} ${item.level ? `is-h${item.level}` : ''}`}
      onClick={() => onPick(item.action)}
    >
      <span className="emd__row-label">{item.label}</span>
      {item.hint ? <span className="emd__row-hint">{item.hint}</span> : null}
    </button>
  )
}

export interface SelectionAnchor {
  left: number
  top: number
  right: number
  bottom: number
}

const SELECTION_ACTION_GROUPS: Array<
  Array<{ action: EditorAction; icon: IconName; label: string; hint?: string }>
> = [
  [
    { action: 'bold', icon: 'bold', label: '加粗', hint: 'Ctrl+B' },
    { action: 'italic', icon: 'italic', label: '斜体', hint: 'Ctrl+I' },
    { action: 'strike', icon: 'strike', label: '删除线' },
  ],
  [
    { action: 'code', icon: 'code', label: '行内代码' },
    { action: 'math-inline', icon: 'math', label: '行内公式' },
    { action: 'link', icon: 'link', label: '链接' },
  ],
]

/** 随选中文本出现的浮动格式条：位置由真实 DOM Range 决定，动作复用右键菜单统一选区逻辑 */
export function SelectionToolbar({
  anchor,
  active = [],
  onAction,
}: {
  anchor: SelectionAnchor
  active?: EditorAction[]
  onAction: (action: EditorAction) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: anchor.left, top: anchor.bottom + 8 })
  const on = new Set(active)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const w = el.offsetWidth || 170
    const h = el.offsetHeight || 28
    const scroller = el.closest('.editor-scroll')?.getBoundingClientRect()
    const bounds = scroller
      ? {
          left: scroller.left + 8,
          right: scroller.right - 8,
          top: scroller.top + 6,
          bottom: scroller.bottom - 6,
        }
      : {
          left: 8,
          right: window.innerWidth - 8,
          top: 8,
          bottom: window.innerHeight - 8,
        }
    const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max))
    // 选区矩形由字形行盒/行内背景算出，带亚像素误差；取整后再比较，避免格式条随选区重算上下微跳
    const left = Math.round(clamp((anchor.left + anchor.right) / 2 - w / 2, bounds.left, bounds.right - w))
    let top = Math.round(anchor.bottom + 8)
    if (top + h > bounds.bottom) {
      const above = Math.round(anchor.top - 8 - h)
      top = above >= bounds.top ? above : Math.round(clamp(bounds.bottom - h, bounds.top, Math.max(bounds.top, bounds.bottom - h)))
    }
    setPos((prev) => (prev.left === left && prev.top === top ? prev : { left, top }))
  }, [anchor.left, anchor.top, anchor.right, anchor.bottom])

  return (
    <div
      ref={ref}
      className="weft-selbar"
      style={{ left: pos.left, top: pos.top }}
      role="toolbar"
      aria-label="文本格式"
      onMouseDown={(event) => event.preventDefault()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {SELECTION_ACTION_GROUPS.map((group, groupIndex) => (
        <Fragment key={groupIndex}>
          {groupIndex > 0 ? <span className="weft-selbar__divider" /> : null}
          {group.map((item) => (
            <button
              key={item.action}
              type="button"
              className={`weft-selbar__btn ${on.has(item.action) ? 'is-on' : ''}`}
              title={`${item.label}${item.hint ? ` (${item.hint})` : ''}`}
              aria-label={item.label}
              onClick={() => onAction(item.action)}
            >
              <EmdIcon name={item.icon} />
            </button>
          ))}
        </Fragment>
      ))}
    </div>
  )
}

export function EditorMenu({ x, y, active = [], mode = 'doc', onClose, onAction }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const [sub, setSub] = useState<'clip' | 'turn' | 'insert' | null>(null)
  const [subShift, setSubShift] = useState(0)
  const [subLeft, setSubLeft] = useState(false)
  const on = new Set(active)

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (event.button === 2) return
      if (!ref.current?.contains(event.target as Node)) onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const KEEP_OPEN_ACTIONS = new Set<EditorAction>([
    'bold',
    'italic',
    'strike',
    'code',
    'link',
    'quote',
    'bullet',
    'ordered',
    'task',
    'math-inline',
    'paragraph',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
  ])
  const run = (action: EditorAction) => {
    onAction(action)
    if (!KEEP_OPEN_ACTIONS.has(action)) onClose()
  }

  const width = 248
  const [pos, setPos] = useState({ left: x, top: y })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const w = el.offsetWidth || width
    const h = el.offsetHeight || (mode === 'code' ? 220 : 220)
    const vw = window.innerWidth
    const vh = window.innerHeight
    const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max))
    let next = { left: clamp(x, 8, vw - w - 8), top: clamp(y, 8, vh - h - 8) }
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const rect = sel.getRangeAt(0).getBoundingClientRect()
      if (rect.width > 0 || rect.height > 0) {
        const alignLeft = clamp(rect.left, 8, vw - w - 8)
        const candidates = [
          { left: alignLeft, top: rect.bottom + 10 },
          { left: alignLeft, top: rect.top - 10 - h },
          { left: rect.right + 10, top: clamp(y, 8, vh - h - 8) },
          { left: rect.left - 10 - w, top: clamp(y, 8, vh - h - 8) },
        ]
        for (const c of candidates) {
          if (c.left >= 8 && c.top >= 8 && c.left + w <= vw - 8 && c.top + h <= vh - 8) {
            next = c
            break
          }
        }
      }
    }
    setPos((prev) => (prev.left === next.left && prev.top === next.top ? prev : next))
  }, [x, y])

  const openSub = (id: 'clip' | 'turn' | 'insert', event: ReactMouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const subHeight = id === 'turn' ? 332 : id === 'clip' ? 120 : 196
    const overflow = rect.top + subHeight - (window.innerHeight - 8)
    setSubShift(overflow > 0 ? -overflow : 0)
    setSubLeft(rect.right + 212 > window.innerWidth)
    setSub(id)
  }

  const subPanel = (id: 'clip' | 'turn' | 'insert', items: ListItem[]) =>
    sub === id ? (
      <div className={`emd__sub ${subLeft ? 'is-left' : ''}`} style={{ top: subShift }} role="menu">
        {items.map((item) => (
          <ListRow key={item.action} item={item} on={on.has(item.action)} onPick={run} />
        ))}
      </div>
    ) : null

  const entry = (
    id: 'clip' | 'turn' | 'insert',
    label: string,
    icon: IconName,
    items: ListItem[],
    activeHint: boolean
  ) => (
    <div className="emd__entry" onMouseEnter={(event) => openSub(id, event)}>
      <button type="button" className={`emd__entry-btn ${activeHint ? 'is-on' : ''}`} onClick={(event) => openSub(id, event)}>
        <span className="emd__entry-ico">
          <EmdIcon name={icon} />
        </span>
        <span className="emd__entry-label">{label}</span>
        <span className="emd__entry-chev">
          <EmdIcon name="chevron" />
        </span>
      </button>
      {subPanel(id, items)}
    </div>
  )

  // 代码块内：插入 / 段落结构对 CM 没有意义，只保留文本编辑类操作
  if (mode === 'code') {
    return (
      <div
        ref={ref}
        className="emd"
        style={{ left: pos.left, top: pos.top, width }}
        role="menu"
        onMouseDown={(event) => event.preventDefault()}
        onContextMenu={(event) => event.preventDefault()}
      >
        <div className="emd__grid emd__grid--4" onMouseEnter={() => setSub(null)}>
          {CLIP_TILES.map((item) => (
            <Tile key={item.action} item={item} on={false} onPick={run} />
          ))}
        </div>
        <div className="emd__list">
          {entry('clip', '复制 / 粘贴为…', 'clip-more', CLIP_MORE, false)}
          {CODE_ROWS.map((item) => (
            <ListRow key={item.action} item={item} on={false} onPick={run} />
          ))}
        </div>
      </div>
    )
  }

  return (
    <div
      ref={ref}
      className="emd"
      style={{ left: pos.left, top: pos.top, width }}
      role="menu"
      onMouseDown={(event) => event.preventDefault()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="emd__grid emd__grid--4" onMouseEnter={() => setSub(null)}>
        {CLIP_TILES.map((item) => (
          <Tile key={item.action} item={item} on={false} onPick={run} />
        ))}
      </div>
      <div className="emd__grid emd__grid--5" onMouseEnter={() => setSub(null)}>
        {FORMAT_TILES.map((item) => (
          <Tile key={item.action} item={item} on={on.has(item.action)} onPick={run} />
        ))}
      </div>
      <div className="emd__list">
        {entry('clip', '复制 / 粘贴为…', 'clip-more', CLIP_MORE, false)}
        {entry('turn', '段落与结构', 'turn', TURN, TURN.some((item) => on.has(item.action)))}
        {entry('insert', '插入', 'insert', INSERT, INSERT.some((item) => on.has(item.action)))}
      </div>
    </div>
  )
}