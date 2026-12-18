import type { DatabaseSync } from "node:sqlite";
import type { AgentRow } from "../db/types.js";
import { getPane, HerdrError, type HerdrPaneInfo } from "./herdr.js";

/**
 * Item 126: repairing and auditing the herdr ids on agents rows. herdr reuses
 * workspace/pane ids after a restart, so a stored id can end up naming
 * another agent's pane, or nothing.
 */

/** Marks a retired id: kept for the record, matches no real herdr object. */
export const STALE_PREFIX = "stale:";

export interface HerdrIds {
  workspace: string;
  tab: string;
  pane: string;
}

const FORMATS: Record<keyof HerdrIds, { pattern: RegExp; example: string }> = {
  workspace: { pattern: /^w[0-9A-Za-z]+$/, example: "w14" },
  tab: { pattern: /^w[0-9A-Za-z]+:t[0-9A-Za-z]+$/, example: "w14:t2" },
  pane: { pattern: /^w[0-9A-Za-z]+:p[0-9A-Za-z]+$/, example: "w14:p1" },
};

const KEYS = ["workspace", "tab", "pane"] as const;

export const isStale = (id: string): boolean => id.startsWith(STALE_PREFIX);

const retire = (id: string): string => (isStale(id) ? id : `${STALE_PREFIX}${id}`);

export function rowIds(row: AgentRow): HerdrIds {
  return { workspace: row.herdr_workspace, tab: row.herdr_tab, pane: row.herdr_pane };
}

/**
 * The ids `agent update` should store for `row`, or null when the request
 * changes nothing. Throws — before anything is written — on a malformed or
 * inconsistent id, a pane another row holds, or (unless `verify` is false) a
 * pane herdr doesn't know.
 *
 * `--pane stale` retires all three ids, not just the pane: `agent release`
 * closes whatever `herdr_tab` names, so a recycled tab id is just as unsafe.
 * For the same reason, a verified change takes any tab/workspace the caller
 * didn't pass from herdr's own record of the pane.
 */
export function planIdChange(
  db: DatabaseSync,
  row: AgentRow,
  requested: Partial<HerdrIds>,
  verify: boolean,
): HerdrIds | null {
  const current = rowIds(row);

  if (requested.pane === "stale") {
    if (requested.workspace !== undefined || requested.tab !== undefined) {
      throw new Error("--pane stale retires all three ids; don't combine it with --workspace or --tab");
    }
    const retired = { workspace: retire(current.workspace), tab: retire(current.tab), pane: retire(current.pane) };
    return KEYS.every((k) => retired[k] === current[k]) ? null : retired;
  }

  for (const k of KEYS) {
    const value = requested[k];
    if (value !== undefined && !FORMATS[k].pattern.test(value)) {
      throw new Error(`--${k} must be a herdr ${k} id like ${FORMATS[k].example}: ${value}`);
    }
  }
  if (KEYS.every((k) => requested[k] === undefined || requested[k] === current[k])) return null;

  const next: HerdrIds = { ...current, ...requested };
  if (isStale(next.pane)) {
    throw new Error(`agent #${row.id}'s pane is retired (${next.pane}); pass --pane <id> to give it a real one`);
  }

  if (next.pane !== current.pane) assertPaneFree(db, row.id, next.pane);

  if (verify) {
    const pane = lookupTarget(next.pane);
    const actual: HerdrIds = { workspace: pane.workspace_id, tab: pane.tab_id, pane: next.pane };
    for (const k of ["workspace", "tab"] as const) {
      if (requested[k] !== undefined && requested[k] !== actual[k]) {
        throw new Error(`pane ${next.pane} is in ${k} ${actual[k]} according to herdr, not ${requested[k]}`);
      }
      next[k] = actual[k];
    }
  }

  // A retired tab/workspace left in place (--no-verify) is inert, so it is
  // exempt from the consistency rule.
  for (const k of ["tab", "pane"] as const) {
    if (!isStale(next[k]) && !isStale(next.workspace) && !next[k].startsWith(`${next.workspace}:`)) {
      throw new Error(
        `inconsistent ids: ${k} ${next[k]} is not in workspace ${next.workspace} — ` +
          `pass --workspace, --tab and --pane together`,
      );
    }
  }

  return KEYS.every((k) => next[k] === current[k]) ? null : next;
}

/** Any other row holding the pane blocks it; a `done` one must be retired first. */
function assertPaneFree(db: DatabaseSync, agentId: number, paneId: string): void {
  const holder = db
    .prepare(
      `SELECT id, status FROM agents WHERE herdr_pane = ? AND id != ?
       ORDER BY status = 'done', id LIMIT 1`,
    )
    .get(paneId, agentId) as unknown as Pick<AgentRow, "id" | "status"> | undefined;
  if (!holder) return;
  throw new Error(
    holder.status === "done"
      ? `pane ${paneId} is still referenced by done agent #${holder.id} — if that reference is ` +
          `outdated, retire it first: ledger agent update ${holder.id} --pane stale`
      : `pane ${paneId} belongs to agent #${holder.id} (${holder.status}) — refusing to point ` +
          `agent #${agentId} at it`,
  );
}

function lookupTarget(paneId: string): HerdrPaneInfo {
  try {
    return getPane(paneId, { quiet: true });
  } catch (err) {
    const reason = err instanceof HerdrError ? `${err.code}: ${err.message}` : (err as Error).message;
    throw new Error(`could not verify pane ${paneId} with herdr (${reason}); --no-verify skips this check`);
  }
}

/** One-line audit note appended to the row's outcome. */
export function idChangeNote(from: HerdrIds, to: HerdrIds, verified: boolean): string {
  const changes = KEYS.filter((k) => from[k] !== to[k]).map((k) => `${k} ${from[k]} -> ${to[k]}`);
  const unverified = verified ? "" : " (unverified)";
  return `[${new Date().toISOString().slice(0, 10)}] herdr ids changed${unverified}: ${changes.join(", ")}`;
}

export interface PaneMismatch {
  kind: "missing" | "shared";
  pane: string;
  agents: { id: number; project_id: number; status: AgentRow["status"] }[];
  suggestions: string[];
}

/**
 * Report-only. `missing`: a non-done row whose pane herdr doesn't know (done
 * rows with a closed pane are the normal released state). `shared`: two or
 * more rows hold one pane id and it matters — one of them isn't done, or the
 * pane exists. With `useHerdr` false only the database is consulted.
 */
export function findPaneMismatches(
  db: DatabaseSync,
  opts: { projectId?: number; useHerdr: boolean },
): { mismatches: PaneMismatch[]; note: string | null } {
  const rows = db.prepare("SELECT * FROM agents ORDER BY id").all() as unknown as AgentRow[];
  const byPane = new Map<string, AgentRow[]>();
  for (const row of rows) {
    if (isStale(row.herdr_pane)) continue;
    byPane.set(row.herdr_pane, [...(byPane.get(row.herdr_pane) ?? []), row]);
  }

  let note: string | null = null;
  /** undefined = couldn't observe, which is not evidence either way (C7). */
  const exists = (paneId: string): boolean | undefined => {
    if (!opts.useHerdr || note) return undefined;
    try {
      getPane(paneId, { quiet: true });
      return true;
    } catch (err) {
      if (err instanceof HerdrError) return err.code === "pane_not_found" ? false : undefined;
      note = `herdr pane checks unavailable: ${(err as Error).message}`;
      return undefined;
    }
  };

  const mismatches: PaneMismatch[] = [];
  for (const [pane, holders] of byPane) {
    if (opts.projectId !== undefined && !holders.some((a) => a.project_id === opts.projectId)) continue;
    const open = holders.filter((a) => a.status !== "done");
    const shared = holders.length > 1;
    if (!shared && open.length === 0) continue;

    const live = exists(pane);
    const describe = (list: AgentRow[]) => list.map(({ id, project_id, status }) => ({ id, project_id, status }));
    if (live === false && open.length > 0) {
      mismatches.push({
        kind: "missing",
        pane,
        agents: describe(open),
        suggestions: open.map((a) => `ledger agent update ${a.id} --pane <pane-id|stale>`),
      });
    }
    if (shared && (open.length > 0 || live === true)) {
      // Suggest retiring the done rows; keep the newest if all are done.
      const outdated = open.length > 0 ? holders.filter((a) => a.status === "done") : holders.slice(0, -1);
      mismatches.push({
        kind: "shared",
        pane,
        agents: describe(holders),
        suggestions: outdated.length
          ? outdated.map((a) => `ledger agent update ${a.id} --pane stale`)
          : holders.map((a) => `ledger agent update ${a.id} --pane <pane-id|stale>`),
      });
    }
  }
  return { mismatches, note };
}
