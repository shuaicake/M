import type { FileNode } from '../types'

function normKey(path: string) {
  return path.replace(/\//g, '\\').toLowerCase()
}

export function findTreeNode(root: FileNode, path: string): FileNode | null {
  const target = normKey(path)
  const walk = (node: FileNode): FileNode | null => {
    if (normKey(node.path) === target) return node
    for (const child of node.children ?? []) {
      const hit = walk(child)
      if (hit) return hit
    }
    return null
  }
  return walk(root)
}

/** 懒加载目录：用 readTree 结果替换树上对应节点 */
export function patchTreeDir(root: FileNode, dirPath: string, loaded: FileNode): FileNode {
  const target = normKey(dirPath)
  const patch = (node: FileNode): FileNode => {
    if (normKey(node.path) === target) {
      return {
        ...loaded,
        path: node.path,
        name: node.name,
        shallow: false,
      }
    }
    if (!node.children?.length) return node
    return { ...node, children: node.children.map(patch) }
  }
  return patch(root)
}