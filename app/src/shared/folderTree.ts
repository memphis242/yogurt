import type { Folder } from './types'

type Node = Pick<Folder, 'id' | 'name'> & { parentId?: string }

/** each folder's subfolders, in the order given (the chosen order); a parent that isn't there counts as the top level */
function childrenOf<F extends Node>(folders: F[]): Map<string | undefined, F[]> {
  const ids = new Set(folders.map((f) => f.id))
  const kids = new Map<string | undefined, F[]>()
  for (const f of folders) {
    const p = f.parentId && ids.has(f.parentId) && f.parentId !== f.id ? f.parentId : undefined
    kids.set(p, [...(kids.get(p) ?? []), f])
  }
  return kids
}

/**
 * The folders as the sidebar shows them: depth first, each with its depth and whether it has subfolders. A folder in
 * a loop (which the store refuses, but a phone or an old backup might bring) is shown at the top level once.
 */
export function folderRows<F extends Node>(folders: F[]): Array<{ folder: F; depth: number; hasChildren: boolean }> {
  const kids = childrenOf(folders)
  const out: Array<{ folder: F; depth: number; hasChildren: boolean }> = []
  const seen = new Set<string>()
  const walk = (parent: string | undefined, depth: number) => {
    for (const f of kids.get(parent) ?? []) {
      if (seen.has(f.id)) continue
      seen.add(f.id)
      out.push({ folder: f, depth, hasChildren: !!kids.get(f.id)?.length })
      walk(f.id, depth + 1)
    }
  }
  walk(undefined, 0)
  for (const f of folders) if (!seen.has(f.id)) { seen.add(f.id); out.push({ folder: f, depth: 0, hasChildren: false }) }
  return out
}

/** a folder and every folder inside it */
export function subtree(folders: Node[], id: string): Set<string> {
  const kids = childrenOf(folders)
  const out = new Set<string>()
  const walk = (at: string) => { if (out.has(at)) return; out.add(at); for (const k of kids.get(at) ?? []) walk(k.id) }
  walk(id)
  return out
}

/** "Work / Clients / Acme": where a folder sits, for a label or a model's prompt */
export function folderPath(folders: Node[], id: string, sep = ' / '): string {
  const byId = new Map(folders.map((f) => [f.id, f]))
  const names: string[] = []
  const seen = new Set<string>()
  for (let at = byId.get(id); at && !seen.has(at.id); at = at.parentId ? byId.get(at.parentId) : undefined) { seen.add(at.id); names.unshift(at.name) }
  return names.join(sep)
}

/** the places a folder can move to: the top level (null) and any folder not inside it */
export function moveTargets<F extends Node>(folders: F[], id: string): F[] {
  const inside = subtree(folders, id)
  return folderRows(folders).map((r) => r.folder).filter((f) => !inside.has(f.id))
}

/**
 * The order to save after folders were moved among their siblings: each folder's subfolders in the order they now
 * have in `ids`, and the whole tree written out depth first, so a parent always comes before what is inside it.
 */
export function treeOrder<F extends Node>(folders: F[], ids: string[]): string[] {
  const rank = new Map(ids.map((id, i) => [id, i]))
  const sorted = [...folders].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
  return folderRows(sorted).map((r) => r.folder.id)
}
