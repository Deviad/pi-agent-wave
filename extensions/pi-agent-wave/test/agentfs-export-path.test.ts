import { afterEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentFsExportPathError, agentFsExportTarget, exportOwnedAgentFsChanges, type AgentFsAudit, type AgentFsChange } from "../lib/agentfs-sandbox.ts";

/**
 * The export applies a worker's changes to the operator's workspace, and its removal is recursive. These
 * tests hand it audits that were not built honestly and check that nothing outside the workspace, and not
 * the workspace itself, is ever written or removed. Every scratch tree keeps bystander files beside and
 * above the workspace, so an escape is caught by a bystander disappearing and stays inside the scratch tree.
 */

const scratchRoots: string[] = [];
afterEach(() => { for (const root of scratchRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function tree() {
	const top = realpathSync(mkdtempSync(join(tmpdir(), "agentfs-export-path-")));
	scratchRoots.push(top);
	const workspace = join(top, "people", "me", "workspace");
	const outside = join(top, "people", "me", "outside");
	mkdirSync(join(workspace, "src", "old"), { recursive: true });
	mkdirSync(outside, { recursive: true });
	const bystanders = [join(top, "top-file"), join(top, "people", "neighbour"), join(top, "people", "me", "dotfile"), join(outside, "document"), join(workspace, "keep.txt")];
	for (const file of bystanders) writeFileSync(file, "keep\n");
	writeFileSync(join(workspace, "src", "old", "a.txt"), "old\n");
	writeFileSync(join(workspace, "src", "gone.txt"), "gone\n");
	return { top, workspace, outside, bystanders };
}

function audit(owned: AgentFsChange[]): AgentFsAudit {
	return { changes: owned, owned, ignored: [], violations: [], errors: [] } as unknown as AgentFsAudit;
}

function assertBystanders(bystanders: readonly string[]): void {
	for (const file of bystanders) assert.equal(readFileSync(file, "utf8"), "keep\n", `${file} must survive`);
}

describe("AgentFS export paths", () => {
	test("owned deletions and directories inside the workspace are applied", () => {
		const t = tree();
		exportOwnedAgentFsChanges("agentfs", "unused.db", t.workspace, audit([
			{ path: "src/new/deep", kind: "directory", mode: 0o755 },
			{ path: "src/old", kind: "delete" },
			{ path: "src/gone.txt", kind: "delete" },
			{ path: "src/never-existed", kind: "delete" },
		]));
		assert.ok(existsSync(join(t.workspace, "src", "new", "deep")));
		assert.ok(!existsSync(join(t.workspace, "src", "old")));
		assert.ok(!existsSync(join(t.workspace, "src", "gone.txt")));
		assertBystanders(t.bystanders);
	});

	test("a change that names the workspace, climbs out of it or is absolute removes and writes nothing", () => {
		const t = tree();
		const hostile = ["", ".", "..", "../outside", "../../..", "src/../../outside", "src/../..", "src//gone.txt", "./src", "src/.", t.outside, join(t.top, "people"), "src/\0x"];
		// Every hostile path above resolves inside this scratch tree, so a regression here loses scratch only.
		for (const path of hostile) {
			for (const kind of ["delete", "directory"] as const) {
				// A valid deletion listed first must not be applied either: every path is checked before the first is touched.
				assert.throws(() => exportOwnedAgentFsChanges("agentfs", "unused.db", t.workspace, audit([{ path: "src/gone.txt", kind: "delete" }, { path, kind }])), AgentFsExportPathError, `must refuse ${kind} ${JSON.stringify(path)}`);
				assert.ok(existsSync(join(t.workspace, "src", "gone.txt")), `nothing may be applied before ${JSON.stringify(path)} is refused`);
			}
		}
		assert.ok(existsSync(join(t.workspace, "src", "old", "a.txt")));
		assertBystanders(t.bystanders);
	});

	test("a path that reaches outside through a symbolic link is refused; the link itself can be removed", () => {
		const t = tree();
		symlinkSync(t.outside, join(t.workspace, "link"));
		assert.throws(() => exportOwnedAgentFsChanges("agentfs", "unused.db", t.workspace, audit([{ path: "link/document", kind: "delete" }])), AgentFsExportPathError);
		assert.throws(() => exportOwnedAgentFsChanges("agentfs", "unused.db", t.workspace, audit([{ path: "link/new", kind: "directory" }])), AgentFsExportPathError);
		assertBystanders(t.bystanders);
		exportOwnedAgentFsChanges("agentfs", "unused.db", t.workspace, audit([{ path: "link", kind: "delete" }]));
		assert.ok(!existsSync(join(t.workspace, "link")));
		assertBystanders(t.bystanders);
	});

	test("a filesystem root or a relative path is not a workspace", () => {
		const t = tree();
		assert.throws(() => exportOwnedAgentFsChanges("agentfs", "unused.db", "/", audit([{ path: "definitely-not-here-agentfs-export", kind: "delete" }])), AgentFsExportPathError);
		assert.throws(() => exportOwnedAgentFsChanges("agentfs", "unused.db", "relative/workspace", audit([])), AgentFsExportPathError);
		assert.equal(agentFsExportTarget(t.workspace, "src/gone.txt"), join(t.workspace, "src", "gone.txt"));
		assertBystanders(t.bystanders);
	});
});
