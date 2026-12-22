import type { CSSProperties } from 'react'

export type IconName =
  | 'folder'
  | 'folder-open'
  | 'file'
  | 'search'
  | 'outline'
  | 'diagram'
  | 'plus'
  | 'folder-plus'
  | 'chevron'
  | 'fold'
  | 'dots'
  | 'settings'
  | 'sun'
  | 'moon'
  | 'panel'
  | 'source'
  | 'eye'
  | 'split'
  | 'download'
  | 'pdf'
  | 'html'
  | 'docx'
  | 'md'
  | 'text'
  | 'close'
  | 'minimize'
  | 'maximize'
  | 'restore'
  | 'trash'
  | 'edit'
  | 'copy'
  | 'external'
  | 'save'
  | 'check'
  | 'refresh'
  | 'focus'
  | 'typewriter'
  | 'arrow-right'
  | 'camera'
  | 'info'
  | 'film'
  | 'play'
  | 'pause'
  | 'volume'
  | 'volume-mute'
  | 'fullscreen'
  | 'exit-fullscreen'
  | 'pip'
  | 'camera2'
  | 'zoom'
  | 'zoom-out'
  | 'help'
  | 'ratio'
  | 'next'

const paths: Record<IconName, JSX.Element> = {
  folder: <path d="M3.5 7.5a2 2 0 0 1 2-2h3.2l1.8 2h8a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />,
  'folder-open': (
    <>
      <path d="M3.5 8a2 2 0 0 1 2-2h3l1.8 2h7.5a2 2 0 0 1 2 2v1" />
      <path d="M4 10.5h16.2l-2 7a2 2 0 0 1-1.9 1.5H5.6a2 2 0 0 1-2-2.3z" />
    </>
  ),
  file: (
    <>
      <path d="M6 3.5h7l5 5V20a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z" />
      <path d="M13 3.5V9h5" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.2" />
      <path d="m16 16 4 4" />
    </>
  ),
  outline: (
    <>
      <path d="M4 6h6M4 12h10M4 18h14" />
      <circle cx="3" cy="6" r="0.4" />
    </>
  ),
  diagram: (
    <>
      <rect x="3.5" y="3.5" width="6" height="5" rx="1.4" />
      <rect x="14.5" y="15.5" width="6" height="5" rx="1.4" />
      <path d="M6.5 8.5v4a2 2 0 0 0 2 2h6.5M14.5 18h-4" />
      <path d="M12 12v3" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  'folder-plus': (
    <>
      <path d="M3.5 7.5a2 2 0 0 1 2-2h3.2l1.8 2h8a2 2 0 0 1 2 2v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />
      <path d="M12 11v5M9.5 13.5h5" />
    </>
  ),
  chevron: <path d="m9 6 6 6-6 6" />,
  fold: (
    <>
      <path d="m8 6 4 4 4-4" />
      <path d="m8 18 4-4 4 4" />
    </>
  ),
  dots: (
    <>
      <circle cx="6" cy="12" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="18" cy="12" r="1" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 8.7a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M2.5 12h2M19.5 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4" />
    </>
  ),
  moon: <path d="M20 13.5A8 8 0 1 1 10.5 4a6.4 6.4 0 0 0 9.5 9.5z" />,
  panel: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M9.5 4.5v15" />
    </>
  ),
  source: <path d="m9 8-4 4 4 4M15 8l4 4-4 4" />,
  eye: (
    <>
      <path d="M2.8 12S6 6.5 12 6.5 21.2 12 21.2 12 18 17.5 12 17.5 2.8 12 2.8 12z" />
      <circle cx="12" cy="12" r="2.6" />
    </>
  ),
  split: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M12 4.5v15" />
    </>
  ),
  download: <path d="M12 4v10m0 0 4-4m-4 4-4-4M4.5 17.5v1a1.5 1.5 0 0 0 1.5 1.5h12a1.5 1.5 0 0 0 1.5-1.5v-1" />,
  pdf: (
    <>
      <path d="M7 2.8h6.6l4.6 4.6V20a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 20V4A1.2 1.2 0 0 1 7 2.8z" fill="currentColor" opacity="0.1" />
      <path d="M7 2.8h6.6l4.6 4.6V20a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 20V4A1.2 1.2 0 0 1 7 2.8z" />
      <path d="M13.4 2.8v4.8h4.8" />
      <path d="M8.4 19.4v-4.6h1.2a1.6 1.6 0 0 1 0 3.2H8.4zm0 0v2.2" strokeWidth="1.8" />
      <path d="M13 14.8h1.1a2.3 2.3 0 0 1 0 4.6H13zm0 0v4.6" strokeWidth="1.8" />
    </>
  ),
  docx: (
    <>
      <rect x="3" y="3.2" width="18" height="17.6" rx="2.4" fill="currentColor" opacity="0.1" />
      <rect x="3" y="3.2" width="18" height="17.6" rx="2.4" />
      <path d="M5.4 8.6l2.1 7.2 2.2-5.4 2.2 5.4 2.1-7.2" strokeWidth="2" />
      <path d="M15.4 12.8h1.4M15.4 16h1.4" strokeWidth="2" />
    </>
  ),
  html: (
    <>
      <path d="M7 2.8h6.6l4.6 4.6V20a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 20V4A1.2 1.2 0 0 1 7 2.8z" fill="currentColor" opacity="0.1" />
      <path d="M7 2.8h6.6l4.6 4.6V20a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 20V4A1.2 1.2 0 0 1 7 2.8z" />
      <path d="M13.4 2.8v4.8h4.8" />
      <path d="M9.6 14.4 7.8 16.4l1.8 2M14.4 14.4l1.8 2-1.8 2M12.9 13.6l-1.2 5.6" strokeWidth="1.8" />
    </>
  ),
  md: (
    <>
      <path d="M7 2.8h6.6l4.6 4.6V20a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 20V4A1.2 1.2 0 0 1 7 2.8z" fill="currentColor" opacity="0.1" />
      <path d="M7 2.8h6.6l4.6 4.6V20a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 20V4A1.2 1.2 0 0 1 7 2.8z" />
      <path d="M13.4 2.8v4.8h4.8" />
      <path d="M5.6 19.6v-6l2.6 3.4 2.6-3.4v6M11.6 13.6v5.8h2.6" strokeWidth="2" fill="none" />
    </>
  ),
  text: (
    <>
      <path d="M7 2.8h6.6l4.6 4.6V20a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 20V4A1.2 1.2 0 0 1 7 2.8z" fill="currentColor" opacity="0.1" />
      <path d="M7 2.8h6.6l4.6 4.6V20a1.2 1.2 0 0 1-1.2 1.2H7A1.2 1.2 0 0 1 5.8 20V4A1.2 1.2 0 0 1 7 2.8z" />
      <path d="M13.4 2.8v4.8h4.8" />
      <path d="M9 13h6M9 16.2h4.6M9 19.4h2.8" strokeWidth="2" />
    </>
  ),
  close: <path d="m6 6 12 12M18 6 6 18" />,
  minimize: <path d="M5 12h14" />,
  maximize: <rect x="5.5" y="5.5" width="13" height="13" rx="1.5" />,
  restore: (
    <>
      <rect x="4.5" y="7.5" width="11" height="11" rx="1.5" />
      <path d="M8 7.5V6a1.5 1.5 0 0 1 1.5-1.5H18A1.5 1.5 0 0 1 19.5 6v8.5A1.5 1.5 0 0 1 18 16h-1.5" />
    </>
  ),
  trash: (
    <>
      <path d="M4.5 6.5h15M9.5 6.5V4.8a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v1.7" />
      <path d="M6.5 6.5 7.4 19a1.5 1.5 0 0 0 1.5 1.4h6.2a1.5 1.5 0 0 0 1.5-1.4l.9-12.5" />
      <path d="M10.5 10v6.5M13.5 10v6.5" />
    </>
  ),
  edit: (
    <>
      <path d="M4.5 19.5h4l10-10a2.1 2.1 0 0 0-3-3l-10 10z" />
      <path d="m14.5 6.5 3 3" />
    </>
  ),
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6A2 2 0 0 0 13.5 4h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2.5" />
    </>
  ),
  external: <path d="M14 4.5h5.5V10M19 5l-8 8M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" />,
  save: (
    <>
      <path d="M5 4.5h11L19.5 8v11.5a1 1 0 0 1-1 1h-13a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1z" />
      <path d="M8 4.5V9h7V4.5M8 20v-6h8v6" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7" />,
  refresh: <path d="M19 12a7 7 0 1 1-2.1-5M19 4v4h-4" />,
  focus: (
    <>
      <path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15" />
    </>
  ),
  typewriter: (
    <>
      <path d="M4 6h16M4 12h10M4 18h13" />
      <path d="M19 15.5v5" />
    </>
  ),
  camera: (
    <>
      <path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2l1.2-2h6.6L16.5 7h2A1.5 1.5 0 0 1 20 8.5v9A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5z" />
      <circle cx="12" cy="12.8" r="3.3" />
    </>
  ),
  'arrow-right': <path d="M5 12h14m0 0-5-5m5 5-5 5" />,
  info: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 8v5.5" />
      <path d="M12 17v1.8" strokeWidth={2.4} />
    </>
  ),
  film: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="M8 5v14M16 5v14M3.5 9.5H8M3.5 14.5H8M16 9.5h4.5M16 14.5h4.5" />
    </>
  ),
  play: <path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none" />,
  pause: (
    <>
      <rect x="7" y="5" width="3.5" height="14" rx="1" fill="currentColor" stroke="none" />
      <rect x="13.5" y="5" width="3.5" height="14" rx="1" fill="currentColor" stroke="none" />
    </>
  ),
  volume: (
    <>
      <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" />
      <path d="M15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11" />
    </>
  ),
  'volume-mute': (
    <>
      <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" />
      <path d="m16 9.5 5 5m0-5-5 5" />
    </>
  ),
  fullscreen: <path d="M4.5 9V4.5H9M15 4.5h4.5V9M19.5 15v4.5H15M9 19.5H4.5V15" />,
  'exit-fullscreen': <path d="M9 4.5V9H4.5M19.5 9H15V4.5M15 19.5V15h4.5M4.5 15H9v4.5" />,
  pip: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <rect x="12" y="11.5" width="6.5" height="4.5" rx="1" fill="currentColor" stroke="none" />
    </>
  ),
  camera2: (
    <>
      <path d="M4 8.5h3l1.4-2h7.2L17 8.5h3v10H4z" />
      <circle cx="12" cy="13.5" r="3" />
    </>
  ),
  zoom: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="m20 20-4.5-4.5M8.5 11h5M11 8.5v5" />
    </>
  ),
  'zoom-out': (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="m20 20-4.5-4.5M8.5 11h5" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M9.6 9.6a2.4 2.4 0 1 1 3.6 2.1c-.9.6-1.2 1.1-1.2 2" />
      <path d="M12 17v1.2" strokeWidth={2.2} />
    </>
  ),
  ratio: (
    <>
      <rect x="3.5" y="5.5" width="17" height="13" rx="2" />
      <path d="M8 15V9h4" />
    </>
  ),
  next: <path d="M7 5.5v13l8-6.5zM17 5.5v13" fill="currentColor" stroke="none" />,
}

interface IconProps {
  name: IconName
  size?: number
  strokeWidth?: number
  className?: string
  style?: CSSProperties
}

export function Icon({ name, size = 18, strokeWidth = 1.6, className, style }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  )
}

export function WeftMark({ size = 22 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="m-mark-ink" x1="9" y1="23" x2="24" y2="9" gradientUnits="userSpaceOnUse">
          <stop stopColor="#3E9C93" />
          <stop offset="0.55" stopColor="#6FB3A9" />
          <stop offset="1" stopColor="#A8DFD5" />
        </linearGradient>
      </defs>
      <rect
        x="0.7"
        y="0.7"
        width="30.6"
        height="30.6"
        rx="8.6"
        fill="currentColor"
        fillOpacity="0.05"
        stroke="currentColor"
        strokeOpacity="0.16"
      />
      <path
        d="M9 22.6V10.6l7 6.9 7-6.9v12"
        stroke="url(#m-mark-ink)"
        strokeWidth="2.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="25.2" cy="22.6" r="1.05" fill="currentColor" fillOpacity="0.62" />
    </svg>
  )
}
