import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

const CLI = join(dirname(fileURLToPath(import.meta.url)), "index.js");
const home = mkdtempSync(join(tmpdir(), "ledger-panes-"));
const bin = mkdtempSync(join(tmpdir(), "ledger-fake-herdr-"));

// Fake herdr: only `pane get` / `pane read`, over a fixed set of live panes.
const LIVE = { "w16:p1": "w16:t1", "w16:p2": "w16:t2", "w17:p1": "w17:t3" };
writeFileSync(
  join(bin, "herdr"),
  `#!${process.execPath}
const [, verb, id] = process.argv.slice(2);
const tab = ${JSON.stringify(LIVE)}[id];
if (!tab) {
  console.log(JSON.stringify({ id: "x", error: { code: "pane_not_found", message: "no pane " + id } }));
  process.exit(1);
}
if (verb === "read") console.log("tail");
else console.log(JSON.stringify({ id: "x", result: { type: "pane_info", pane: {
  pane_id: id, tab_id: tab, workspace_id: id.split(":")[0], agent_status: "idle", cwd: null } } }));
`,
);
chmodSync(join(bin, "herdr"), 0o755);

const ENV = { ...process.env, LEDGER_HOME: home, PATH: `${bin}${delimiter}${process.env["PATH"]}` };

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...ENV, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
function ok(args: string[], env?: Record<string, string>) {
  const r = run(args, env);
  assert.equal(r.code, 0, `ledger ${args.join(" ")} failed: ${r.err}`);
  return r;
}
function refused(args: string[], pattern: RegExp) {
  const r = run(args);
  assert.notEqual(r.code, 0, `ledger ${args.join(" ")} should have failed`);
  assert.match(r.err, pattern);
}
const update = (id: number, ...args: string[]) => ["agent", "update", String(id), ...args];
const get = (id: number) => JSON.parse(ok(["agent", "get", String(id)]).out);
const ids = (id: number) => {
  const a = get(id);
  return [a.herdr_workspace, a.herdr_tab, a.herdr_pane];
};
const catchup = (...args: string[]) => JSON.parse(ok(["catchup", "--json", ...args]).out);

function sql(statement: string): void {
  const db = new DatabaseSync(join(home, "ledger.db"));
  db.exec(statement);
  db.close();
}
function seed(id: number, status: string, ws: string, tab: string, pane: string): void {
  sql(`INSERT INTO agents (id, project_id, task_description, worktree_path, herdr_workspace,
         herdr_tab, herdr_pane, coding_agent, status)
       VALUES (${id}, 1, 't${id}', '/nowhere', '${ws}', '${tab}', '${pane}', 'claude', '${status}')`);
}

ok(["project", "init", "--name", "alpha", "--code", "alp"]);
seed(1, "done", "w16", "w16:t1", "w16:p1"); // old row, id recycled by herdr
seed(2, "working", "w16", "w16:t1", "w16:p1");
seed(3, "idle", "w9", "w9:t1", "w9:p1"); // pane gone
seed(4, "done", "w8", "w8:t1", "w8:p1"); // released: gone pane is normal

test("catchup reports shared and missing panes without fixing anything", () => {
  const found = catchup().pane_mismatches;
  assert.deepEqual(
    found.map((m: { kind: string; pane: string }) => [m.kind, m.pane]),
    [["shared", "w16:p1"], ["missing", "w9:p1"]],
  );
  assert.deepEqual(found[0].suggestions, ["ledger agent update 1 --pane stale"]);
  assert.deepEqual(found[1].suggestions, ["ledger agent update 3 --pane <pane-id|stale>"]);
  const text = ok(["catchup"]).out;
  assert.match(text, /Pane mismatches \(2\):\n {2}w16:p1 shared: #1 \[alpha\] done, #2 \[alpha\] working/);
  // no herdr calls: the collision is still visible, "missing" can't be known
  assert.deepEqual(
    catchup("--idle-pane-lines", "0").pane_mismatches.map((m: { kind: string }) => m.kind),
    ["shared"],
  );
  assert.equal(get(1).herdr_pane, "w16:p1");
});

test("validation: something to update, id formats, consistency", () => {
  refused(update(3), /nothing to update/);
  refused(update(3, "--pane", "p1"), /--pane must be a herdr pane id/);
  refused(update(3, "--tab", "w9:p1"), /--tab must be a herdr tab id/);
  refused(update(3, "--workspace", "w9:t1"), /--workspace must be a herdr workspace id/);
  refused(update(3, "--pane", "w5:p1", "--no-verify"), /inconsistent ids/);
  refused(update(3, "--pane", "w17:p1", "--tab", "w17:t9"), /according to herdr/);
  refused(update(3, "--pane", "stale", "--tab", "w9:t1"), /don't combine/);
});

test("same value is a no-op with a message and no audit note", () => {
  const r = ok(update(2, "--pane", "w16:p1"));
  assert.match(r.err, /no id change/);
  assert.equal(get(2).outcome, null);
});

test("refuses a pane another row holds, and a pane herdr doesn't know", () => {
  refused(update(3, "--pane", "w16:p1", "--no-verify"), /belongs to agent #2 \(working\)/);
  refused(update(3, "--pane", "w9:p7"), /could not verify pane w9:p7.*pane_not_found/);
  seed(5, "done", "w16", "w16:t2", "w16:p2");
  refused(update(3, "--pane", "w16:p2"), /done agent #5.*--pane stale/);
  assert.deepEqual(ids(3), ["w9", "w9:t1", "w9:p1"]);
});

test("--pane stale retires all three ids; --pane restores them, with audit notes", () => {
  ok(update(1, "--outcome", "https://example/pr/1"));
  ok(update(1, "--pane", "stale"));
  assert.deepEqual(ids(1), ["stale:w16", "stale:w16:t1", "stale:w16:p1"]);
  assert.match(ok(update(1, "--pane", "stale")).err, /no id change/);
  const [first, note] = get(1).outcome.split("\n");
  assert.equal(first, "https://example/pr/1");
  assert.match(note, /^\[\d{4}-\d\d-\d\d\] herdr ids changed: .*pane w16:p1 -> stale:w16:p1$/);
  assert.ok(!catchup().pane_mismatches.some((m: { kind: string }) => m.kind === "shared"));

  // tab and workspace come from herdr's record of the pane
  ok(update(1, "--pane", "w17:p1"));
  assert.deepEqual(ids(1), ["w17", "w17:t3", "w17:p1"]);
  assert.equal(get(1).outcome.split("\n").length, 3);
});

test("--no-verify accepts a pane herdr doesn't know; status/outcome combine with ids", () => {
  ok(update(3, "--pane", "w9:p7", "--status", "blocked", "--outcome", "moved", "--no-verify"));
  const a = get(3);
  assert.equal(a.status, "blocked");
  assert.equal(a.herdr_pane, "w9:p7");
  assert.match(a.outcome, /^moved\n.*\(unverified\): pane w9:p1 -> w9:p7$/);
});
