/**
 * 导出 HTML 阅读文档的样式与交互脚本（全内联、零外部依赖）。
 *
 * 设计参考：
 * - 纸面居中、正文宽 ~760px、左侧粘性目录（h1–h3）、滚动高亮当前章节；
 * - 亮 / 暗 / 跟随系统三态切换（localStorage 记住选择）；
 * - 代码块右上角复制按钮，长行自动换行；宽表格外层横向滚动；
 * - 打印（@media print）时去掉侧栏 / 按钮 / 进度条，背景纯白，h1 可分页。
 */

/** 阅读文档主题变量与界面样式（不含正文排版，正文排版来自 paperCss） */
export function readerShellCss(hasToc: boolean): string {
  return `
:root {
  color-scheme: light;
  --bg: #f6f5f2;
  --paper: #ffffff;
  --ink: #1c1c1a;
  --ink-2: #4a4a45;
  --ink-3: #7a7a74;
  --line: #e7e4dd;
  --accent: #1f6feb;
  --code-bg: #f4f4f2;
  --code-border: #e7e4dd;
  --table-line: #ddd9d0;
  --table-head: #f6f4ef;
  --table-zebra: #faf9f7;
  --quote: #c9a227;
  --toc-w: 300px;
  --shadow: 0 1px 2px rgba(16, 16, 14, 0.05), 0 12px 32px rgba(16, 16, 14, 0.06);
}
html[data-theme='dark'] {
  color-scheme: dark;
  --bg: #121211;
  --paper: #191918;
  --ink: #ecebe6;
  --ink-2: #b9b8b1;
  --ink-3: #85847e;
  --line: #2c2c29;
  --accent: #6ea8ff;
  --code-bg: #20201e;
  --code-border: #2e2e2b;
  --table-line: #34342f;
  --table-head: #24241f;
  --table-zebra: #1d1d1b;
  --quote: #d4af37;
  --shadow: none;
}
@media (prefers-color-scheme: dark) {
  html[data-theme='auto'] {
    color-scheme: dark;
    --bg: #121211;
    --paper: #191918;
    --ink: #ecebe6;
    --ink-2: #b9b8b1;
    --ink-3: #85847e;
    --line: #2c2c29;
    --accent: #6ea8ff;
    --code-bg: #20201e;
    --code-border: #2e2e2b;
    --table-line: #34342f;
    --table-head: #24241f;
    --table-zebra: #1d1d1b;
    --quote: #d4af37;
    --shadow: none;
  }
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: "Segoe UI", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
}
a { color: var(--accent); }
.layout {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  gap: 0;
  min-height: 100vh;
}
${hasToc ? `.sidebar {
  position: sticky;
  top: 0;
  align-self: stretch;
  width: var(--toc-w);
  height: 100vh;
  overflow-y: auto;
  padding: 36px 14px 48px 28px;
  flex: none;
}
.sidebar__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0 0 10px 10px;
}
.toc-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: transparent;
  color: var(--ink-3);
  font-size: 12px;
  cursor: pointer;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}
.toc-toggle:hover { color: var(--ink); border-color: color-mix(in srgb, var(--ink) 30%, var(--line)); }
/* 折叠态：侧栏只留一个窄条，正文自动展开（宽屏也能收起目录换宽度） */
:root.is-toc-collapsed { --toc-w: 46px; }
:root.is-toc-collapsed .sidebar { padding: 36px 6px 48px 6px; overflow: hidden; }
:root.is-toc-collapsed .sidebar__head { margin: 0 auto; flex-direction: column; }
:root.is-toc-collapsed .sidebar__title,
:root.is-toc-collapsed .toc { display: none; }
.sidebar__title {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.08em;
  color: var(--ink-3);
  margin: 0 0 10px 10px;
  text-transform: uppercase;
}
.toc { display: block; }
.toc__list { list-style: none; margin: 0; padding: 0; }
.toc__item { position: relative; }
.toc__item > .toc__caret {
  position: absolute;
  top: 5px;
  left: 0;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--ink-3);
  cursor: pointer;
  transition: color 120ms ease, background 120ms ease, transform 120ms ease;
}
.toc__item > .toc__caret:hover { color: var(--ink); background: color-mix(in srgb, var(--ink) 8%, transparent); }
.toc__item > .toc__caret svg { width: 11px; height: 11px; transition: transform 140ms ease; }
.toc__item > .toc__caret[aria-expanded='false'] svg { transform: rotate(-90deg); }
.toc a {
  display: flex;
  align-items: center;
  padding: 5px 10px 5px 8px;
  border-left: 2px solid transparent;
  border-radius: 0 6px 6px 0;
  color: var(--ink-2);
  text-decoration: none;
  font-size: 13px;
  line-height: 1.5;
  transition: color 120ms ease, background 120ms ease, border-color 120ms ease;
}
.toc__item.has-children > a { padding-left: 20px; }
.toc a:hover { color: var(--ink); background: color-mix(in srgb, var(--ink) 6%, transparent); }
.toc a.is-active { color: var(--accent); border-left-color: var(--accent); background: color-mix(in srgb, var(--accent) 8%, transparent); }
.toc__label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.toc__item.has-children > .toc__list { margin-left: 15px; padding-left: 0; }
.toc__item.has-children.is-collapsed > .toc__list { display: none; }
.toc__item[data-depth='3'] > a,
.toc__item[data-depth='4'] > a { font-size: 12.4px; color: var(--ink-3); }
.toc__item.is-collapsed > a { opacity: 0.75; }
` : ''}
.main {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 1120px;
  padding: 40px 32px 96px;
}
.paper {
  background: var(--paper);
  border: 1px solid var(--line);
  border-radius: 14px;
  box-shadow: var(--shadow);
  padding: 52px 56px 64px;
}
/* 滚动条：跟随主题的细条，不刺眼 */
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  background: color-mix(in srgb, var(--ink) 22%, transparent);
  border-radius: 99px;
  border: 3px solid transparent;
  background-clip: content-box;
}
::-webkit-scrollbar-thumb:hover { background: color-mix(in srgb, var(--ink) 40%, transparent); background-clip: content-box; }
@media (max-width: 1020px) {
  .sidebar { display: none; }
  .main { max-width: 100%; padding: 20px 14px 64px; }
  .paper { padding: 34px 24px 48px; border-radius: 10px; }
}
.topbar {
  position: fixed;
  top: 18px;
  right: 22px;
  z-index: 30;
  display: flex;
  align-items: center;
  gap: 6px;
}
.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: color-mix(in srgb, var(--paper) 86%, transparent);
  color: var(--ink-2);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  backdrop-filter: blur(8px);
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}
.icon-btn:hover { color: var(--ink); border-color: color-mix(in srgb, var(--ink) 28%, var(--line)); }
.icon-btn svg { width: 14px; height: 14px; }
.theme-btn { width: 32px; padding: 0; justify-content: center; }
.theme-ico { display: inline-flex; align-items: center; }
.theme-ico svg { display: block; width: 15px; height: 15px; }
.progress {
  position: fixed;
  top: 0;
  left: 0;
  width: 100%;
  height: 2px;
  z-index: 40;
  background: transparent;
  pointer-events: none;
}
.progress span {
  display: block;
  height: 100%;
  width: 0;
  background: var(--accent);
  transition: width 80ms linear;
}
.to-top {
  position: fixed;
  right: 22px;
  bottom: 22px;
  z-index: 30;
  opacity: 0;
  pointer-events: none;
  transition: opacity 160ms ease;
}
.to-top.is-shown { opacity: 1; pointer-events: auto; }
.doc-head { margin: 0 0 2.4em; padding-bottom: 1.3em; border-bottom: 1px solid var(--line); }
.doc-head h1 { font-size: 2.1em; line-height: 1.28; margin: 0 0 0.34em; letter-spacing: -0.015em; color: var(--ink); font-weight: 700; }
.doc-head__sub { margin: 0 0 0.7em; font-size: 1.02em; color: var(--ink-2); }
.doc-head__meta { margin: 0; font-size: 12.5px; color: var(--ink-3); }
/* 视频降级块：封面帧 + 名称 + 路径（无播放器环境下的降级呈现） */
.markdown-body .weft-export-video { margin: 1.3em 0; text-align: center; }
.markdown-body .weft-export-video img { display: block; max-width: 100%; margin: 0 auto; }
.weft-export-video__cap { display: flex; flex-direction: column; align-items: center; gap: 3px; margin-top: 8px; }
.weft-export-video__name { font-size: 0.92em; font-weight: 600; color: var(--ink-2); }
.weft-export-video__path { font-size: 0.8em; color: var(--ink-3); word-break: break-all; }
/* 任务列表：li[data-task] 去掉圆点，用伪元素画复选框 */
.markdown-body li[data-task] { list-style: none; }
.markdown-body li[data-task]::before {
  content: '';
  display: inline-block;
  width: 13px;
  height: 13px;
  margin-right: 7px;
  margin-left: -5px;
  vertical-align: -2px;
  border: 1.5px solid color-mix(in srgb, var(--ink) 42%, transparent);
  border-radius: 3.5px;
  background: transparent;
}
.markdown-body li[data-task='x']::before {
  border-color: var(--accent);
  background: var(--accent);
  content: '';
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 12'%3E%3Cpath d='M2.5 6.2l2.3 2.3 4.7-5' fill='none' stroke='%23fff' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
  background-size: 11px 11px;
  background-position: center;
  background-repeat: no-repeat;
}
.markdown-body li[data-task='x'] { color: var(--ink-3); }
.markdown-body ul:has(> li[data-task]) { padding-left: 1.4em; }
.copy-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--ink-3);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  opacity: 0;
  transition: opacity 120ms ease, color 120ms ease, background 120ms ease;
}
.markdown-body pre { position: relative; }
.markdown-body pre:hover .copy-btn,
.copy-btn:focus-visible { opacity: 1; }
.copy-btn:hover { color: var(--ink); background: color-mix(in srgb, var(--ink) 8%, transparent); }
.copy-btn.is-done { color: #2e7d32; opacity: 1; }
.table-scroll { overflow-x: auto; margin: 1.35em 0; }
.table-scroll table { margin: 0; }
img { cursor: zoom-in; }
img.is-zoomed {
  position: fixed;
  inset: 0;
  z-index: 60;
  width: auto;
  max-width: 94vw;
  max-height: 94vh;
  margin: auto;
  cursor: zoom-out;
  background: var(--paper);
  border-radius: 8px;
  box-shadow: 0 24px 80px rgba(0, 0, 0, 0.55);
}
.zoom-backdrop {
  position: fixed;
  inset: 0;
  z-index: 55;
  background: rgba(8, 8, 8, 0.72);
}
@media print {
  html, body { background: #fff !important; }
  .sidebar, .topbar, .progress, .to-top, .copy-btn, .zoom-backdrop { display: none !important; }
  .main { max-width: none; padding: 0; }
  .paper { border: 0; border-radius: 0; box-shadow: none; padding: 0; }
  a { color: inherit; }
}
`
}

/** 阅读文档交互脚本（ES5 语法，老浏览器也能跑，约 3KB） */
export const READER_SCRIPT = `(function () {
  var root = document.documentElement;
  // 初始主题由导出时按选项写进 data-theme（auto / light / dark）；
  // 用户点了主题按钮才记住自己的选择（localStorage），初始加载不无条件写它，避免覆盖导出选项
  var KEY = 'weft-export-theme';
  var ICON_MONITOR = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="12.5" rx="2"/><path d="M8.5 20.5h7M12 16.5v4"/></svg>';
  var ICON_SUN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
  var ICON_MOON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
  function themeLabel(mode) { return mode === 'auto' ? '跟随系统' : mode === 'light' ? '浅色' : '深色'; }
  function applyTheme(mode, persist) {
    root.setAttribute('data-theme', mode);
    if (persist) {
      try { localStorage.setItem(KEY, mode); } catch (e) {}
    }
    var btn = document.getElementById('theme-btn');
    if (btn) {
      var label = themeLabel(mode);
      btn.setAttribute('aria-label', '切换主题（当前：' + label + '，点击切换）');
      btn.setAttribute('title', '切换主题（当前：' + label + '，点击切换）');
      var ico = document.getElementById('theme-ico');
      if (ico) ico.innerHTML = mode === 'light' ? ICON_SUN : mode === 'dark' ? ICON_MOON : ICON_MONITOR;
    }
  }
  applyTheme(root.getAttribute('data-theme') || 'auto', false);
  var themeBtn = document.getElementById('theme-btn');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var cur = root.getAttribute('data-theme') || 'auto';
      applyTheme(cur === 'auto' ? 'dark' : cur === 'dark' ? 'light' : 'auto', true);
    });
  }

  // 侧栏目录折叠：记住状态（宽屏下收起目录换正文宽度）
  var TOC_KEY = 'weft-export-toc-collapsed';
  var tocBtn = document.getElementById('toc-toggle');
  function setTocCollapsed(collapsed, persist) {
    if (collapsed) root.classList.add('is-toc-collapsed');
    else root.classList.remove('is-toc-collapsed');
    if (tocBtn) {
      tocBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      tocBtn.setAttribute('title', collapsed ? '展开目录' : '收起目录');
      tocBtn.innerHTML = collapsed ? '&raquo;' : '&laquo;';
    }
    if (persist) {
      try { localStorage.setItem(TOC_KEY, collapsed ? '1' : '0'); } catch (e) {}
    }
  }
  var tocSaved = null;
  try { tocSaved = localStorage.getItem(TOC_KEY); } catch (e) {}
  if (tocBtn) {
    setTocCollapsed(tocSaved === '1', false);
    tocBtn.addEventListener('click', function () {
      setTocCollapsed(!root.classList.contains('is-toc-collapsed'), true);
    });
  }

  // 目录按标题层级折叠：点前面的小箭头展开 / 收起该级的子目录
  Array.prototype.forEach.call(document.querySelectorAll('.toc__caret'), function (caret) {
    caret.addEventListener('click', function (event) {
      event.preventDefault();
      event.stopPropagation();
      var item = caret.parentNode;
      var collapsed = item.classList.toggle('is-collapsed');
      caret.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      if (collapsed && lastActive && item.contains(lastActive)) lastActive = null;
    });
  });

  var progressBar = document.getElementById('progress-bar');
  var toTop = document.getElementById('to-top');
  var links = Array.prototype.slice.call(document.querySelectorAll('.toc a[href^="#"]'));
  var targets = links.map(function (a) {
    var id = decodeURIComponent(a.getAttribute('href').slice(1));
    return document.getElementById(id);
  });

  function currentId() {
    var y = window.scrollY || window.pageYOffset || 0;
    var best = null;
    for (var i = 0; i < targets.length; i += 1) {
      var el = targets[i];
      if (!el) continue;
      var top = el.getBoundingClientRect().top + y;
      if (top <= y + 96) best = links[i];
    }
    return best;
  }
  var lastActive = null;
  function update() {
    var doc = document.documentElement;
    var y = window.scrollY || window.pageYOffset || 0;
    var max = Math.max(1, doc.scrollHeight - window.innerHeight);
    if (progressBar) progressBar.style.width = Math.min(100, Math.max(0, (y / max) * 100)) + '%';
    if (toTop) toTop.classList.toggle('is-shown', y > 480);
    var active = currentId();
    if (active !== lastActive) {
      if (lastActive) lastActive.classList.remove('is-active');
      if (active) {
        // 当前章节若被折叠着，自动展开它的上级目录
        var up = active.parentNode;
        while (up && up.classList) {
          if (up.classList.contains('toc__item') && up.classList.contains('is-collapsed')) {
            up.classList.remove('is-collapsed');
            var c = up.querySelector(':scope > .toc__caret');
            if (c) c.setAttribute('aria-expanded', 'true');
          }
          up = up.parentNode;
        }
        active.classList.add('is-active');
        var side = active.closest ? active.closest('.sidebar') : null;
        if (side) {
          var r = active.getBoundingClientRect();
          var sr = side.getBoundingClientRect();
          if (r.top < sr.top + 40) side.scrollTop -= sr.top + 40 - r.top;
          else if (r.bottom > sr.bottom - 40) side.scrollTop += r.bottom - (sr.bottom - 40);
        }
      }
      lastActive = active;
    }
  }
  var ticking = false;
  window.addEventListener('scroll', function () {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(function () { ticking = false; update(); });
  }, { passive: true });
  update();

  if (toTop) {
    toTop.addEventListener('click', function () {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  // 代码块复制按钮
  var pres = document.querySelectorAll('.markdown-body pre');
  Array.prototype.forEach.call(pres, function (pre) {
    if (pre.querySelector('.copy-btn')) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn';
    btn.textContent = '复制';
    btn.setAttribute('aria-label', '复制代码');
    btn.addEventListener('click', function () {
      var code = pre.querySelector('code');
      var text = code ? code.textContent : pre.textContent;
      function done() {
        btn.textContent = '已复制';
        btn.classList.add('is-done');
        setTimeout(function () { btn.textContent = '复制'; btn.classList.remove('is-done'); }, 1400);
      }
      function legacy() {
        var ta = document.createElement('textarea');
        ta.value = text || '';
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch (e) {}
        document.body.removeChild(ta);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text || '').then(done, legacy);
      } else legacy();
    });
    pre.appendChild(btn);
  });

  // 图片点击放大
  var backdrop = null;
  Array.prototype.forEach.call(document.querySelectorAll('.markdown-body img'), function (img) {
    img.addEventListener('click', function (event) {
      event.stopPropagation();
      if (img.classList.contains('is-zoomed')) {
        img.classList.remove('is-zoomed');
        if (backdrop) { backdrop.parentNode.removeChild(backdrop); backdrop = null; }
        return;
      }
      img.classList.add('is-zoomed');
      backdrop = document.createElement('div');
      backdrop.className = 'zoom-backdrop';
      backdrop.addEventListener('click', function () {
        img.classList.remove('is-zoomed');
        if (backdrop) { backdrop.parentNode.removeChild(backdrop); backdrop = null; }
      });
      document.body.appendChild(backdrop);
    });
  });
  document.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    var zoomed = document.querySelector('img.is-zoomed');
    if (zoomed) {
      zoomed.classList.remove('is-zoomed');
      if (backdrop) { backdrop.parentNode.removeChild(backdrop); backdrop = null; }
    }
  });
})();`
