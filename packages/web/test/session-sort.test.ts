import { expect, test } from "bun:test";
import { loadSessionSort, type SessionSort, sortSessions } from "../src/lib/session-sort";
import { gatewaySession } from "./fixtures";

const stored = { access: "free", phase: "stored" } as const;
const sessions = [
	gatewaySession({ ...stored, id: "a", title: "Task 10", projectRoot: "/x/web", createdAt: 3, modifiedAt: 4 }),
	gatewaySession({ ...stored, id: "b", title: "task 9", projectRoot: "/y/api", createdAt: 1, modifiedAt: 9 }),
	gatewaySession({ ...stored, id: "c", title: "Alpha", projectRoot: "/y/web", createdAt: 2, modifiedAt: 6 }),
	gatewaySession({ ...stored, id: "d", title: "Beta", projectRoot: "/x/web", createdAt: 5, modifiedAt: 5 }),
	gatewaySession({ id: "live", title: "Zulu", projectRoot: "/z/zoo", createdAt: 0, modifiedAt: 0 }),
];

test.each<[SessionSort, string[]]>([
	["updated", ["live", "b", "c", "d", "a"]],
	["created", ["live", "d", "a", "c", "b"]],
	["name", ["live", "c", "d", "b", "a"]],
	// same-named projects stay apart, newest first within one
	["project", ["live", "b", "d", "a", "c"]],
])("sorts by %s, hosted sessions first", (sort, order) => {
	expect(sortSessions(sessions, sort).map(s => s.id)).toEqual(order);
});

test("an unknown or unreadable stored choice falls back to last updated", () => {
	expect(loadSessionSort({ getItem: () => "created" })).toBe("created");
	expect(loadSessionSort({ getItem: () => "bogus" })).toBe("updated");
	expect(
		loadSessionSort({
			getItem: () => {
				throw new Error("storage disabled");
			},
		}),
	).toBe("updated");
});
