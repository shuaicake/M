import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { useWeft } from '../store'
import { bridge } from '../lib/bridge'
import { jumpToHit, plainText } from '../lib/jump'
import type { SearchFileResult } from '../types'
import { Icon } from './Icons'

interface FlatHit {
  key: string
  line: number
  text: string
  path: string
  file: string
}

export function SearchPanel() {
  const rootPath = useWeft((state) => state.rootPath)
  const openFile = useWeft((state) => state.openFile)
  const openFind = useWeft((state) => state.openFind)

  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchFileResult[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [cursor, setCursor] = useState(0)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const keyword = query.trim()

  useEffect(() => {
    if (!keyword || !rootPath) {
      setResults(null)
      setBusy(false)
      return
    }
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(async () => {
      setBusy(true)
      try {
        setResults(await bridge.fs.search(rootPath, keyword))
      } finally {
        setBusy(false)
      }
    }, 260)
    return () => {
      if (timer.current) clearTimeout(timer.current)
    }
  }, [keyword, rootPath])

  // 顶栏刷新：跳过防抖，立即按当前关键词重跑一次搜索
  useEffect(() => {
    if (!keyword || !rootPath) return
    const onRefresh = () => {
      if (timer.current) clearTimeout(timer.current)
      setBusy(true)
      void bridge.fs
        .search(rootPath, keyword)
        .then(setResults)
        .finally(() => setBusy(false))
    }
    window.addEventListener('weft:refresh-search', onRefresh)
    return () => window.removeEventListener('weft:refresh-search', onRefresh)
  }, [keyword, rootPath])

  const flat = useMemo<FlatHit[]>(
    () =>
      (results ?? []).flatMap((file) =>
        file.hits.map((hit) => ({
          key: `${file.path}-${hit.line}`,
          line: hit.line,
          text: hit.text,
          path: file.path,
          file: file.name,
        }))
      ),
    [results]
  )

  useEffect(() => {
    setCursor(0)
  }, [keyword, results])

  useEffect(() => {
    document.querySelector('.sidebar .search-hits .is-active')?.scrollIntoView({ block: 'nearest' })
  }, [cursor])

  const jump = async (hit: FlatHit | undefined) => {
    if (!hit) return
    await openFile(hit.path)
    jumpToHit({ line: hit.line, text: plainText(hit.text), keyword })
    openFind(keyword)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      setQuery('')
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!flat.length) return
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setCursor((current) => Math.min(flat.length - 1, Math.max(0, current + delta)))
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      void jump(flat[cursor] ?? flat[0])
    }
  }

  return (
    <>
      <div className="searchbox">
        <Icon name="search" size={14} />
        <input
          value={query}
          placeholder="在所有文件中搜索…"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {busy ? (
          <span style={{ fontSize: 10.5 }}>…</span>
        ) : keyword ? (
          <button
            className="searchbox__clear"
            title="清空"
            onClick={() => {
              setQuery('')
              document.querySelector<HTMLInputElement>('.sidebar .searchbox input')?.focus()
            }}
          >
            ×
          </button>
        ) : null}
      </div>

      {keyword ? (
        <div className="search-meta">
          {rootPath ? `${(results ?? []).length} 个文件 · ${flat.length} 处命中` : '未打开文件夹'}
        </div>
      ) : null}

      {!keyword ? (
        <div className="sidebar__empty">
          输入关键词，搜索当前文件夹里的所有 Markdown。
          <br />
          点击结果会打开文件、定位并高亮命中文字。
        </div>
      ) : !rootPath ? (
        <div className="sidebar__empty">先打开一个文件夹，才能搜索其中的内容。</div>
      ) : results === null ? (
        <div className="sidebar__empty">正在检索文件夹…</div>
      ) : results.length === 0 ? (
        <div className="sidebar__empty">没有找到包含「{keyword}」的内容。</div>
      ) : (
        <div className="search-hits">
          {results.map((file) => (
            <div key={file.path} className="search-result">
              <button
                className="search-result__file"
                onClick={() => void openFile(file.path)}
                title={file.path}
                style={{ width: '100%', textAlign: 'left' }}
              >
                <Icon name="file" size={13} />
                {file.name}
              </button>
              {file.hits.map((hit) => {
                const index = flat.findIndex(
                  (item) => item.path === file.path && item.line === hit.line
                )
                return (
                  <button
                    key={`${file.path}-${hit.line}`}
                    className={`search-result__hit ${cursor === index ? 'is-active' : ''}`}
                    style={{ width: '100%', textAlign: 'left', display: 'block' }}
                    onMouseEnter={() => setCursor(index)}
                    onClick={() => {
                      setCursor(index)
                      void jump(flat[index])
                    }}
                  >
                    <span style={{ opacity: 0.6, marginRight: 6 }}>{hit.line}</span>
                    {highlight(hit.text, keyword)}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
      )}
    </>
  )
}

function highlight(text: string, keyword: string) {
  if (!keyword) return <>{text}</>
  const index = text.toLowerCase().indexOf(keyword.toLowerCase())
  if (index < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, index)}
      <mark>{text.slice(index, index + keyword.length)}</mark>
      {text.slice(index + keyword.length)}
    </>
  )
}
