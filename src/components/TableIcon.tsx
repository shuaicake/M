/** 表格浮动工具条用到的线性图标 */
export function TableIcon({ name }: { name: string }) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  }
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" {...common}>
      {name === 'row-before' ? (
        <>
          <rect x="3" y="13" width="18" height="8" rx="1.6" />
          <path d="M12 3v6M9.2 5.8 12 3l2.8 2.8" />
        </>
      ) : null}
      {name === 'row-after' ? (
        <>
          <rect x="3" y="3" width="18" height="8" rx="1.6" />
          <path d="M12 21v-6M9.2 18.2 12 21l2.8-2.8" />
        </>
      ) : null}
      {name === 'col-before' ? (
        <>
          <rect x="13" y="3" width="8" height="18" rx="1.6" />
          <path d="M3 12h6M5.8 9.2 3 12l2.8 2.8" />
        </>
      ) : null}
      {name === 'col-after' ? (
        <>
          <rect x="3" y="3" width="8" height="18" rx="1.6" />
          <path d="M21 12h-6M18.2 9.2 21 12l-2.8 2.8" />
        </>
      ) : null}
      {name === 'row-delete' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="1.6" />
          <path d="M3 12h18M9 17h6" />
        </>
      ) : null}
      {name === 'col-delete' ? (
        <>
          <rect x="4" y="3" width="16" height="18" rx="1.6" />
          <path d="M12 3v18M17 9v6" />
        </>
      ) : null}
      {name === 'header' ? (
        <>
          <rect x="3" y="4" width="18" height="16" rx="1.6" />
          <path d="M3 9h18" />
          <rect x="3" y="4" width="18" height="5" fill="currentColor" stroke="none" opacity="0.28" />
        </>
      ) : null}
      {name === 'table-delete' ? (
        <>
          <path d="M4 7h16M9.5 7V4.8h5V7" />
          <path d="M6.4 7l1 12.4h9.2l1-12.4" />
          <path d="M10 11v4.6M14 11v4.6" />
        </>
      ) : null}
      {name === 'table-grid' ? (
        <>
          <rect x="3" y="3" width="18" height="18" rx="1.8" />
          <path d="M3 9.2h18M3 15.4h18M9.2 3v18M15.4 3v18" />
        </>
      ) : null}
      {name === 'more' ? (
        <>
          <circle cx="12" cy="5" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
          <circle cx="12" cy="19" r="1.6" fill="currentColor" stroke="none" />
        </>
      ) : null}
      {name === 'align-left' ? <path d="M4 6h16M4 10h10M4 14h16M4 18h10" /> : null}
      {name === 'align-center' ? <path d="M4 6h16M7 10h10M4 14h16M7 18h10" /> : null}
      {name === 'align-right' ? <path d="M4 6h16M10 10h10M4 14h16M10 18h10" /> : null}
    </svg>
  )
}
