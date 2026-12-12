import {
  ancestorsOf,
  checkParent,
  depthOf,
  descendantIds,
  heightOf,
  nearestAncestor,
  subtreeIds,
  treeOrder,
  type TreeNode,
} from './blog-tree';

// a
// ├─ b (sort 1)
// │  └─ c
// └─ d (sort 0)
// e
const n = (id: string, parent_id: string | null, sort_order = 0): TreeNode => ({
  id,
  parent_id,
  sort_order,
});
const NODES = [
  n('a', null, 0),
  n('b', 'a', 1),
  n('c', 'b'),
  n('d', 'a', 0),
  n('e', null, 1),
];

describe('blog-tree (M184 D19)', () => {
  it('depth, height, descendants, subtree', () => {
    expect(depthOf(NODES, 'a')).toBe(1);
    expect(depthOf(NODES, 'c')).toBe(3);
    expect(heightOf(NODES, 'a')).toBe(3);
    expect(heightOf(NODES, 'c')).toBe(1);
    expect([...descendantIds(NODES, 'a')].sort()).toEqual(['b', 'c', 'd']);
    expect(subtreeIds(NODES, 'b').sort()).toEqual(['b', 'c']);
  });

  it('tree order: depth-first, siblings by sort_order', () => {
    expect(treeOrder(NODES).map((x) => `${x.node.id}${x.depth}`)).toEqual([
      'a1',
      'd2',
      'b2',
      'c3',
      'e1',
    ]);
  });

  it('checkParent refuses itself, a descendant, unknown ids and depth 4', () => {
    expect(checkParent(NODES, 'a', 'a', 3)).toBe('invalid');
    expect(checkParent(NODES, 'a', 'c', 3)).toBe('invalid');
    expect(checkParent(NODES, 'a', 'zzz', 3)).toBe('invalid');
    // New category under c would be level 4.
    expect(checkParent(NODES, null, 'c', 3)).toBe('too_deep');
    expect(checkParent(NODES, null, 'b', 3)).toBe('ok');
    // Moving the subtree b (height 2) under d (depth 2) gives 4 levels.
    expect(checkParent(NODES, 'b', 'd', 3)).toBe('too_deep');
    // Moving b under e: 1 + 2 = 3 levels, fine.
    expect(checkParent(NODES, 'b', 'e', 3)).toBe('ok');
    expect(checkParent(NODES, 'c', null, 3)).toBe('ok');
  });

  it('ancestors skip nodes that fail the filter (untranslated ancestor)', () => {
    expect(ancestorsOf(NODES, 'c').map((x) => x.id)).toEqual(['a', 'b']);
    expect(
      ancestorsOf(NODES, 'c', (x) => x.id !== 'b').map((x) => x.id),
    ).toEqual(['a']);
    expect(nearestAncestor(NODES, 'c', (x) => x.id !== 'b')?.id).toBe('a');
    expect(nearestAncestor(NODES, 'a', () => true)).toBeNull();
  });
});
