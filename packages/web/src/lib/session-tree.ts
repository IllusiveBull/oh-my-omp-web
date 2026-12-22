import type { SessionTreeNode } from "@omp-web/protocol";

export interface TreeRow {
	node: SessionTreeNode;
	/** Indentation: how many side branches lie between the row and the trunk. */
	depth: number;
}

/**
 * The tree as a list, top to bottom: a conversation runs straight down, and where it forks each side branch is indented
 * and comes before the one the session is on (else the newest), which goes on at the same depth. So the current branch
 * is never indented and ends the list.
 */
export function treeRows(nodes: readonly SessionTreeNode[], usersOnly: boolean, filter: string): TreeRow[] {
	const children = Map.groupBy(nodes, node => node.parentId);
	const query = filter.trim().toLowerCase();
	const rows: TreeRow[] = [];
	// A stack, not recursion: a session is thousands of messages deep. The last pushed comes out first.
	const stack: TreeRow[] = [];
	const push = (parentId: string | null, depth: number): void => {
		const next = children.get(parentId);
		if (!next) return;
		const main = next.find(node => node.active) ?? next.at(-1)!;
		stack.push({ node: main, depth });
		for (const node of next.toReversed()) if (node !== main) stack.push({ node, depth: depth + 1 });
	};
	push(null, 0);
	for (let row = stack.pop(); row; row = stack.pop()) {
		const { node, depth } = row;
		if ((!usersOnly || node.kind === "user") && (query === "" || node.text.toLowerCase().includes(query))) {
			rows.push(row);
		}
		push(node.id, depth);
	}
	return rows;
}
