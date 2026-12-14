import { useEffect, useState, type ReactNode } from 'react'
import { useWeft } from '../store'
import { bridge, isDesktop } from '../lib/bridge'
import { Icon, type IconName } from './Icons'
import type { EditorMode, ImageDirMode, ImagePathMode, ThemeMode } from '../types'
import {
  KEY_ACTIONS,
  PRESET_LABELS,
  accelFromEvent as keymapAccelFromEvent,
  prettyCombo,
  resolveKeymap,
  type KeymapPreset,
} from '../lib/keymap'

const SECTIONS: { id: 'general' | 'markdown' | 'capture' | 'keymap'; label: string; icon: IconName }[] = [
  { id: 'general', label: '基本配置', icon: 'settings' },
  { id: 'markdown', label: 'Markdown', icon: 'outline' },
  { id: 'capture', label: '截图', icon: 'camera' },
  { id: 'keymap', label: '快捷键', icon: 'focus' },
]

type SectionId = (typeof SECTIONS)[number]['id']

/** 打开文件夹时的默认行为：跟「记住选择，下次不再询问」写的是同一个设置 */
const FOLDER_MODES: { value: 'ask' | 'this' | 'new'; label: string }[] = [
  { value: 'ask', label: '每次询问' },
  { value: 'this', label: '当前窗口' },
  { value: 'new', label: '新窗口' },
]

const MARKDOWN_SHORTCUTS: { keys: string; desc: string }[] = [
  { keys: 'Ctrl + N', desc: '新建文档' },
  { keys: 'Ctrl + O', desc: '打开文件夹' },
  { keys: 'Ctrl + Shift + O', desc: '打开文件' },
  { keys: 'Ctrl + S', desc: '保存' },
  { keys: 'Ctrl + Shift + S', desc: '另存为' },
  { keys: 'Ctrl + P', desc: '快速打开' },
  { keys: 'Ctrl + F', desc: '在本文中查找' },
  { keys: 'Ctrl + Shift + P', desc: '命令面板' },
  { keys: 'Ctrl + \\', desc: '编辑 ↔ 源码分栏' },
  { keys: 'Ctrl + 空格', desc: '任务行：切换勾选' },
  { keys: 'Ctrl + Shift + M', desc: '插入流程图' },
  { keys: 'Ctrl + Shift + K', desc: '插入代码块' },
  { keys: 'Ctrl + Shift + `', desc: '行内代码' },
  { keys: 'Tab / Shift + Tab', desc: '代码块缩进 / 反缩进' },
  { keys: 'Ctrl + /', desc: '代码块注释' },
  { keys: 'Ctrl + Enter', desc: '跳出代码块' },
  { keys: 'Ctrl + Shift + C', desc: '复制当前代码块' },
  { keys: 'Ctrl + Shift + E', desc: '导出 PDF' },
  { keys: 'Ctrl + Shift + F', desc: '在文件夹里搜索' },
  { keys: 'Ctrl + = / -', desc: '放大 / 缩小字号' },
]

const CAPTURE_TAGS = [
  '矩形 / 箭头 / 画笔',
  '文字 / 序号',
  '马赛克 / 模糊',
  '聚光灯 / 贴纸',
  '长截图拼接',
  'OCR · Shift+C',
  '贴图置顶 · Ctrl+T',
]

function prettyAccel(accelerator: string) {
  return accelerator
    .replace(/CommandOrControl|CmdOrCtrl|Command|Control/gi, 'Ctrl')
    .split('+')
    .join(' + ')
}

function acceleratorFromEvent(event: React.KeyboardEvent<HTMLInputElement>) {
  const mods: string[] = []
  if (event.ctrlKey) mods.push('CommandOrControl')
  if (event.altKey) mods.push('Alt')
  if (event.shiftKey) mods.push('Shift')
  if (event.metaKey) mods.push('Super')
  const code = event.code
  let key = ''
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3)
  else if (/^Digit\d$/.test(code)) key = code.slice(5)
  else if (/^F\d{1,2}$/.test(code)) key = code
  else if (code === 'PrintScreen') key = 'PrintScreen'
  else if (code === 'Backquote') key = '`'
  else if (code === 'Minus') key = '-'
  else if (code === 'Equal') key = '='
  if (!key || mods.length === 0) return null
  return [...mods, key].join('+')
}

function SettingsCard({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="settings__card">
      <header className="settings__card-head">
        <div className="settings__card-title-row">
          <h3>{title}</h3>
          {hint ? (
            <span className="settings__hint-tip">
              <button type="button" className="settings__hint-btn" title={hint} aria-label={`${title}说明`}>
                <span className="settings__hint-glyph" aria-hidden>
                  !
                </span>
              </button>
              <span className="settings__hint-popover" role="tooltip">
                {hint}
              </span>
            </span>
          ) : null}
        </div>
      </header>
      <div className="settings__card-body">{children}</div>
    </section>
  )
}

function SettingsToggle({
  label,
  detail,
  checked,
  disabled,
  onChange,
}: {
  label: string
  detail?: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <label className={`settings__toggle ${disabled ? 'is-disabled' : ''}`}>
      <span className="settings__toggle-text">
        <span className="settings__toggle-label">{label}</span>
        {detail ? <span className="settings__toggle-detail">{detail}</span> : null}
      </span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="settings__toggle-track" aria-hidden />
    </label>
  )
}

export function SettingsDialog() {
  const open = useWeft((state) => state.settingsOpen)
  const settings = useWeft((state) => state.settings)
  const updateSettings = useWeft((state) => state.updateSettings)
  const setSettingsOpen = useWeft((state) => state.setSettingsOpen)
  const [section, setSection] = useState<SectionId>('general')
  const [info, setInfo] = useState<{ version: string; electron: string; userData: string } | null>(null)

  useEffect(() => {
    if (!open) return
    void bridge.app.info().then(setInfo)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSettingsOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, setSettingsOpen])

  if (!open) return null

  const themes: { value: ThemeMode; label: string; icon: IconName }[] = [
    { value: 'light', label: '浅色', icon: 'sun' },
    { value: 'dark', label: '深色', icon: 'moon' },
    { value: 'system', label: '跟随系统', icon: 'settings' },
  ]

  const modes: { value: EditorMode; label: string; icon: IconName }[] = [
    { value: 'wysiwyg', label: '编辑', icon: 'edit' },
    { value: 'source', label: '源码分栏', icon: 'split' },
    { value: 'read', label: '阅读', icon: 'eye' },
  ]

  const imageDirs: { value: ImageDirMode; label: string; hint: string }[] = [
    { value: 'assets', label: 'assets 目录', hint: '与文档同级，推荐' },
    { value: 'same', label: '文档同目录', hint: '图片与 md 并列' },
    { value: 'custom', label: '自定义', hint: '全局统一路径' },
  ]

  const pathModes: { value: ImagePathMode; label: string; hint: string }[] = [
    { value: 'relative', label: '相对路径', hint: 'assets/…' },
    { value: 'absolute', label: '绝对路径', hint: '完整磁盘路径' },
  ]

  const keymapResolved = resolveKeymap(settings.keymapPreset, settings.keybindings)
  const keymapDupes = new Set<string>()
  {
    const seen = new Map<string, number>()
    for (const combo of Object.values(keymapResolved)) {
      if (!combo) continue
      seen.set(combo, (seen.get(combo) ?? 0) + 1)
    }
    for (const [combo, count] of seen) if (count > 1) keymapDupes.add(combo)
  }
  let keymapGroup = ''

  return (
    <div className="modal" onMouseDown={(event) => event.target === event.currentTarget && setSettingsOpen(false)}>
      <div className="settings" role="dialog" aria-label="设置">
        <aside className="settings__nav">
          <div className="settings__brand">
            <span className="settings__brand-mark">M</span>
            <span className="settings__brand-text">设置</span>
          </div>
          <nav className="settings__nav-list" aria-label="设置分类">
            {SECTIONS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`settings__nav-item ${section === item.id ? 'is-active' : ''}`}
                onClick={() => setSection(item.id)}
              >
                <span className="settings__nav-icon">
                  <Icon name={item.icon} size={15} />
                </span>
                <span className="settings__nav-label">{item.label}</span>
              </button>
            ))}
          </nav>
        </aside>

        <div className="settings__body">
          <button className="settings__close" type="button" title="关闭 (Esc)" onClick={() => setSettingsOpen(false)}>
            <Icon name="close" size={15} />
          </button>

          <div className="settings__stack">
            {section === 'general' ? (
              <>
                <SettingsCard title="外观" hint="主题与正文字号，编辑区与阅读区同步。">
                  <div className="settings__labeled">
                    <span className="settings__labeled-title">主题</span>
                    <div className="segmented segmented--settings">
                      {themes.map((item) => (
                        <button
                          key={item.value}
                          type="button"
                          className={settings.theme === item.value ? 'is-active' : ''}
                          onClick={() => void updateSettings({ theme: item.value })}
                        >
                          <Icon name={item.icon} size={13} />
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="settings__labeled settings__labeled--inline">
                    <span className="settings__labeled-title">字号</span>
                    <input
                      className="settings__range"
                      type="range"
                      min={14}
                      max={24}
                      step={1}
                      value={settings.fontSize}
                      onChange={(event) => void updateSettings({ fontSize: Number(event.target.value) })}
                    />
                    <span className="settings__pill">{settings.fontSize} px</span>
                  </div>
                </SettingsCard>

                <SettingsCard
                  title="打开文件夹"
                  hint="勾选过「记住选择」之后，可以在这里改回来；新窗口打开时两个项目能并排对照。"
                >
                  <div className="settings__labeled">
                    <span className="settings__labeled-title">打开方式</span>
                    <div className="segmented segmented--settings">
                      {FOLDER_MODES.map((item) => (
                        <button
                          key={item.value}
                          type="button"
                          className={settings.openFolderMode === item.value ? 'is-active' : ''}
                          onClick={() => void updateSettings({ openFolderMode: item.value })}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </SettingsCard>

                <SettingsCard
                  title="启动与托盘"
                  hint={
                    isDesktop
                      ? '静默启动时只显示托盘，点击图标打开窗口。'
                      : '浏览器预览下无法生效，请使用桌面版。'
                  }
                >
                  <div className="settings__toggle-row">
                    <SettingsToggle
                      label="开机自动启动"
                      checked={settings.launchAtLogin}
                      disabled={!isDesktop}
                      onChange={(launchAtLogin) => {
                        const patch: { launchAtLogin: boolean; silentStart?: boolean } = { launchAtLogin }
                        if (!launchAtLogin && settings.silentStart) patch.silentStart = false
                        void updateSettings(patch)
                      }}
                    />
                    <SettingsToggle
                      label="静默启动"
                      detail="不弹主窗口"
                      checked={settings.silentStart}
                      disabled={!isDesktop || !settings.launchAtLogin}
                      onChange={(silentStart) => void updateSettings({ silentStart })}
                    />
                  </div>
                </SettingsCard>

                <SettingsCard title="应用" hint="版本与本地数据。">
                  <div className="settings__meta-grid">
                    <div className="settings__meta-cell">
                      <span>版本</span>
                      <strong>{info?.version ?? '0.1.0'}</strong>
                    </div>
                    {isDesktop ? (
                      <>
                        <div className="settings__meta-cell">
                          <span>Electron</span>
                          <strong>{info?.electron ?? '-'}</strong>
                        </div>
                        <div className="settings__meta-cell settings__meta-cell--wide">
                          <span>数据目录</span>
                          <strong title={info?.userData ?? ''}>{info?.userData ?? '-'}</strong>
                        </div>
                      </>
                    ) : null}
                  </div>
                  {isDesktop ? (
                    <div className="settings__inline-action">
                      <div>
                        <strong>默认打开 .md</strong>
                        <p>在系统「默认应用」里将 Markdown 指定为 M。</p>
                      </div>
                      <button type="button" className="settings__btn" onClick={() => void bridge.app.defaultApps()}>
                        去设置
                      </button>
                    </div>
                  ) : null}
                </SettingsCard>
              </>
            ) : null}

            {section === 'markdown' ? (
              <>
                <SettingsCard title="编辑" hint="默认视图与写作辅助。">
                  <div className="settings__labeled">
                    <span className="settings__labeled-title">默认视图</span>
                    <div className="segmented segmented--settings segmented--wide">
                      {modes.map((item) => (
                        <button
                          key={item.value}
                          type="button"
                          className={settings.editorMode === item.value ? 'is-active' : ''}
                          onClick={() => void updateSettings({ editorMode: item.value })}
                        >
                          <Icon name={item.icon} size={13} />
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </SettingsCard>

                <SettingsCard title="图片" hint="粘贴、拖入时的保存位置与路径写法。">
                  <span className="settings__labeled-title">存放位置</span>
                  <div className="settings__choice-grid">
                    {imageDirs.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        className={`settings__chip ${settings.imageDirMode === item.value ? 'is-active' : ''}`}
                        onClick={() => void updateSettings({ imageDirMode: item.value })}
                      >
                        <strong>{item.label}</strong>
                        <span>{item.hint}</span>
                      </button>
                    ))}
                  </div>
                  {settings.imageDirMode === 'custom' ? (
                    <div className="settings__field-row">
                      <input
                        className="settings__text"
                        readOnly
                        value={settings.customImageDir ?? ''}
                        placeholder="尚未选择目录"
                      />
                      <button
                        type="button"
                        className="settings__btn settings__btn--accent"
                        onClick={async () => {
                          if (!isDesktop) {
                            useWeft.getState().showToast('浏览器预览无法选文件夹，请使用桌面版 M', 'info')
                            return
                          }
                          setSettingsOpen(false)
                          await new Promise<void>((resolve) => {
                            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
                          })
                          try {
                            const dir = await bridge.dialog.pickDir()
                            if (dir) await updateSettings({ customImageDir: dir })
                          } catch (error) {
                            console.error('[settings] pickDir', error)
                            useWeft.getState().showToast('打开文件夹选择器失败', 'error')
                          } finally {
                            setSettingsOpen(true)
                          }
                        }}
                      >
                        浏览
                      </button>
                    </div>
                  ) : null}
                  <span className="settings__labeled-title settings__labeled-title--gap">写入路径</span>
                  <div className="settings__choice-grid settings__choice-grid--duo">
                    {pathModes.map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        className={`settings__chip ${settings.imagePathMode === item.value ? 'is-active' : ''}`}
                        onClick={() => void updateSettings({ imagePathMode: item.value })}
                      >
                        <strong>{item.label}</strong>
                        <span>{item.hint}</span>
                      </button>
                    ))}
                  </div>
                </SettingsCard>

                <SettingsCard title="快捷键" hint="撰写与导航；截图热键在「截图」页。">
                  <div className="settings__table">
                    <div className="settings__key">
                      <span>呼出截图</span>
                      <kbd>{prettyAccel(settings.captureShortcut)}</kbd>
                    </div>
                    {MARKDOWN_SHORTCUTS.map((item) => (
                      <div key={item.keys} className="settings__key">
                        <span>{item.desc}</span>
                        <kbd>{item.keys}</kbd>
                      </div>
                    ))}
                  </div>
                </SettingsCard>
              </>
            ) : null}

            {section === 'capture' ? (
              <>
                <SettingsCard title="全局热键" hint="在任意软件中按下即可截图；聚焦输入框后键入新组合。">
                  <div className="settings__field-row">
                    <input
                      className="settings__text settings__hotkey"
                      readOnly
                      value={prettyAccel(settings.captureShortcut)}
                      onKeyDown={(event) => {
                        const accelerator = acceleratorFromEvent(event)
                        if (!accelerator) return
                        event.preventDefault()
                        void updateSettings({ captureShortcut: accelerator })
                      }}
                    />
                    {isDesktop ? (
                      <button
                        type="button"
                        className="settings__btn settings__btn--accent"
                        onClick={() => void bridge.capture.start()}
                      >
                        试拍
                      </button>
                    ) : null}
                  </div>
                </SettingsCard>

                <SettingsCard title="截图行为">
                  <div className="settings__card-body--toggles">
                    <SettingsToggle
                      label="完成后复制到剪贴板"
                      checked={settings.capturePaste}
                      onChange={(capturePaste) => void updateSettings({ capturePaste })}
                    />
                    <SettingsToggle
                      label="高分辨率输出"
                      detail="按设备像素比，文件更大更清晰"
                      checked={settings.captureHdpi}
                      onChange={(captureHdpi) => void updateSettings({ captureHdpi })}
                    />
                    <SettingsToggle
                      label="操作音效"
                      checked={settings.captureSounds}
                      onChange={(captureSounds) => void updateSettings({ captureSounds })}
                    />
                  </div>
                  <div className="settings__labeled settings__labeled--stepper">
                    <span className="settings__labeled-title">历史保留</span>
                    <div className="settings__stepper-row">
                      <div className="settings__stepper">
                        <button
                          type="button"
                          className="settings__stepper-btn"
                          aria-label="减少"
                          disabled={settings.captureHistoryLimit <= 0}
                          onClick={() =>
                            void updateSettings({
                              captureHistoryLimit: Math.max(0, settings.captureHistoryLimit - 1),
                            })
                          }
                        >
                          −
                        </button>
                        <input
                          className="settings__stepper-input"
                          type="text"
                          inputMode="numeric"
                          autoComplete="off"
                          value={String(settings.captureHistoryLimit)}
                          onChange={(event) => {
                            const raw = event.target.value.trim()
                            if (raw === '') return
                            const value = Number(raw)
                            if (!Number.isFinite(value)) return
                            void updateSettings({
                              captureHistoryLimit: Math.max(0, Math.min(200, Math.round(value))),
                            })
                          }}
                          onBlur={(event) => {
                            const raw = event.target.value.trim()
                            if (raw === '') void updateSettings({ captureHistoryLimit: 0 })
                          }}
                        />
                        <button
                          type="button"
                          className="settings__stepper-btn"
                          aria-label="增加"
                          disabled={settings.captureHistoryLimit >= 200}
                          onClick={() =>
                            void updateSettings({
                              captureHistoryLimit: Math.min(200, settings.captureHistoryLimit + 1),
                            })
                          }
                        >
                          +
                        </button>
                      </div>
                      <span className="settings__muted">张 · 0 为不保留</span>
                    </div>
                  </div>
                </SettingsCard>

                <SettingsCard title="工具条能力" hint="框选后在工具条中切换。">
                  <div className="settings__tags">
                    {CAPTURE_TAGS.map((tag) => (
                      <span key={tag} className="settings__tag">
                        {tag}
                      </span>
                    ))}
                  </div>
                </SettingsCard>
              </>
            ) : null}

            {section === 'keymap' ? (
              <>
                <SettingsCard
                  title="快捷键预设"
                  hint="切换预设会清除自定义按键；之后仍可逐项修改。"
                >
                  <div className="settings__field-row">
                    <select
                      className="settings__select"
                      value={settings.keymapPreset ?? 'm'}
                      onChange={(event) =>
                        void updateSettings({
                          keymapPreset: event.target.value as KeymapPreset,
                          keybindings: {},
                        })
                      }
                    >
                      {(Object.keys(PRESET_LABELS) as KeymapPreset[]).map((id) => (
                        <option key={id} value={id}>
                          {PRESET_LABELS[id]}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="settings__btn"
                      disabled={!settings.keybindings || !Object.keys(settings.keybindings).length}
                      onClick={() => void updateSettings({ keybindings: {} })}
                    >
                      恢复预设
                    </button>
                  </div>
                </SettingsCard>

                <SettingsCard
                  title="快捷键"
                  hint="点击右侧组合键，再按下新按键；Backspace 清除，Esc 取消。"
                >
                  <div className="settings__keys">
                    {KEY_ACTIONS.map((action) => {
                      const combo = keymapResolved[action.id]
                      const overridden = Boolean(settings.keybindings && action.id in settings.keybindings)
                      const showGroup = action.group !== keymapGroup
                      if (showGroup) keymapGroup = action.group
                      return (
                        <div key={action.id} className="settings__keygroup">
                          {showGroup ? <div className="settings__keygroup-title">{action.group}</div> : null}
                          <div
                            className={`settings__key ${combo && keymapDupes.has(combo) ? 'is-dup' : ''}`}
                            title={combo && keymapDupes.has(combo) ? '与其他动作冲突' : undefined}
                          >
                            <span>{action.label}</span>
                            <span className="settings__key-combo">
                              <input
                                className="settings__text settings__hotkey"
                                readOnly
                                value={prettyCombo(combo)}
                                onFocus={(event) => event.currentTarget.select()}
                                onKeyDown={(event) => {
                                  if (event.key === 'Escape') {
                                    event.currentTarget.blur()
                                    return
                                  }
                                  if (event.key === 'Backspace' || event.key === 'Delete') {
                                    event.preventDefault()
                                    void updateSettings({
                                      keybindings: { ...(settings.keybindings ?? {}), [action.id]: '' },
                                    })
                                    event.currentTarget.blur()
                                    return
                                  }
                                  const next = keymapAccelFromEvent(event)
                                  if (!next) return
                                  event.preventDefault()
                                  void updateSettings({
                                    keybindings: { ...(settings.keybindings ?? {}), [action.id]: next },
                                  })
                                  event.currentTarget.blur()
                                }}
                              />
                              <button
                                type="button"
                                className="settings__key-reset"
                                title="恢复该动作的预设"
                                disabled={!overridden}
                                onClick={() => {
                                  const next = { ...(settings.keybindings ?? {}) }
                                  delete next[action.id]
                                  void updateSettings({ keybindings: next })
                                }}
                              >
                                <Icon name="refresh" size={12} />
                              </button>
                            </span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </SettingsCard>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
