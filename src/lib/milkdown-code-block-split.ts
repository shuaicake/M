/**
 * Milkdown CodeMirrorBlock 在视窗外 5s 会卸载并换成无高亮 placeholder（官方 IO + TEARDOWN）。
 * 分屏右侧在嵌套滚动里更易误判离屏。分屏容器内禁止 scheduleTeardown。
 * @see https://milkdown.dev/docs/api/component-code-block
 */
import { CodeMirrorBlock } from '@milkdown/components/code-block'

const SPLIT_SELECTOR = '.editor-scroll.is-split-pane, .source-pane--prose'

/**
 * 这两个方法在 CodeMirrorBlock 上是 private（只对 TS 不可见，运行时挂在 prototype 上）。
 * 用一份「内部结构」类型描述它们，替换时就不需要逐个 as any。
 */
type CodeMirrorBlockInternals = {
  scheduleTeardown(this: InstanceType<typeof CodeMirrorBlock>): void
  cancelTeardown(this: InstanceType<typeof CodeMirrorBlock>): void
}

const codeMirrorBlockProto = CodeMirrorBlock.prototype as unknown as CodeMirrorBlockInternals

let patched = false
let originalSchedule: CodeMirrorBlockInternals['scheduleTeardown']
let restoredDelay = CodeMirrorBlock.TEARDOWN_DELAY

export function installMilkdownSplitCodeBlockFix() {
  if (patched) return () => {}
  patched = true
  restoredDelay = CodeMirrorBlock.TEARDOWN_DELAY
  CodeMirrorBlock.TEARDOWN_DELAY = Number.MAX_SAFE_INTEGER

  originalSchedule = codeMirrorBlockProto.scheduleTeardown
  codeMirrorBlockProto.scheduleTeardown = function scheduleTeardownSplitSafe(
    this: InstanceType<typeof CodeMirrorBlock>
  ) {
    if (this.dom?.closest(SPLIT_SELECTOR)) {
      codeMirrorBlockProto.cancelTeardown.call(this)
      return
    }
    return originalSchedule.call(this)
  }

  return () => {
    if (!patched) return
    patched = false
    CodeMirrorBlock.TEARDOWN_DELAY = restoredDelay
    codeMirrorBlockProto.scheduleTeardown = originalSchedule
  }
}
