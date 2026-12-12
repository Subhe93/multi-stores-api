// M184 (D19): pure helpers over the category tree of one store (at most 100
// rows, always loaded whole). Depth of a root = 1; the deepest allowed level
// is BLOG_LIMITS.category_depth (3).

export interface TreeNode {
  id: string;
  parent_id: string | null;
  sort_order: number;
}

/** Children of every node id (`null` = roots), siblings by sort_order then id. */
export function childrenIndex<T extends TreeNode>(
  nodes: readonly T[],
): Map<string | null, T[]> {
  const ids = new Set(nodes.map((n) => n.id));
  const out = new Map<string | null, T[]>();
  for (const n of nodes) {
    // A parent outside the list (should not happen) is treated as a root.
    const p = n.parent_id && ids.has(n.parent_id) ? n.parent_id : null;
    const list = out.get(p) ?? [];
    list.push(n);
    out.set(p, list);
  }
  for (const list of out.values())
    list.sort(
      (a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id),
    );
  return out;
}

/** Depth of every node (root = 1). A cycle (never stored) stops the walk. */
export function depthOf(nodes: readonly TreeNode[], id: string): number {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let depth = 0;
  const seen = new Set<string>();
  let cur = byId.get(id);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    depth++;
    cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
  }
  return depth;
}

/** Ids of the descendants of `id` (not `id` itself). */
export function descendantIds(
  nodes: readonly TreeNode[],
  id: string,
): Set<string> {
  const index = childrenIndex(nodes);
  const out = new Set<string>();
  const stack = [...(index.get(id) ?? [])];
  while (stack.length) {
    const n = stack.pop()!;
    if (out.has(n.id) || n.id === id) continue;
    out.add(n.id);
    stack.push(...(index.get(n.id) ?? []));
  }
  return out;
}

/** `id` and its descendants: the category archive and its counts (D19). */
export function subtreeIds(nodes: readonly TreeNode[], id: string): string[] {
  return [id, ...descendantIds(nodes, id)];
}

/** Levels of the subtree under `id`, `id` included (a leaf = 1). */
export function heightOf(nodes: readonly TreeNode[], id: string): number {
  const index = childrenIndex(nodes);
  const walk = (nid: string, seen: Set<string>): number => {
    if (seen.has(nid)) return 0;
    seen.add(nid);
    let best = 0;
    for (const c of index.get(nid) ?? [])
      best = Math.max(best, walk(c.id, seen));
    return 1 + best;
  };
  return walk(id, new Set());
}

export type ParentCheck = 'ok' | 'invalid' | 'too_deep';

/**
 * Whether `parentId` may become the parent of `id` (a new category when `id`
 * is null): not itself, not one of its descendants, known in the list, and
 * the branch stays within `maxDepth` levels.
 */
export function checkParent(
  nodes: readonly TreeNode[],
  id: string | null,
  parentId: string | null,
  maxDepth: number,
): ParentCheck {
  if (parentId === null) {
    return id && heightOf(nodes, id) > maxDepth ? 'too_deep' : 'ok';
  }
  if (!nodes.some((n) => n.id === parentId)) return 'invalid';
  if (id !== null) {
    if (parentId === id) return 'invalid';
    if (descendantIds(nodes, id).has(parentId)) return 'invalid';
  }
  const height = id !== null ? heightOf(nodes, id) : 1;
  return depthOf(nodes, parentId) + height > maxDepth ? 'too_deep' : 'ok';
}

/** Nodes in tree order: depth-first, siblings by sort_order, with their depth. */
export function treeOrder<T extends TreeNode>(
  nodes: readonly T[],
): { node: T; depth: number }[] {
  const index = childrenIndex(nodes);
  const out: { node: T; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const n of index.get(parent) ?? []) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      out.push({ node: n, depth });
      walk(n.id, depth + 1);
    }
  };
  walk(null, 1);
  return out;
}

/**
 * Ancestors of `id` (root first) that pass `keep` (D19: in locale L only the
 * translated ones; an untranslated ancestor is skipped).
 */
export function ancestorsOf<T extends TreeNode>(
  nodes: readonly T[],
  id: string,
  keep: (node: T) => boolean = () => true,
): T[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: T[] = [];
  const seen = new Set<string>([id]);
  let cur = byId.get(id);
  while (cur?.parent_id && !seen.has(cur.parent_id)) {
    seen.add(cur.parent_id);
    const p = byId.get(cur.parent_id);
    if (!p) break;
    if (keep(p)) out.unshift(p);
    cur = p;
  }
  return out;
}

/** Nearest ancestor of `id` passing `keep`, or null. */
export function nearestAncestor<T extends TreeNode>(
  nodes: readonly T[],
  id: string,
  keep: (node: T) => boolean,
): T | null {
  const list = ancestorsOf(nodes, id, keep);
  return list.length ? list[list.length - 1] : null;
}
