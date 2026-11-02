/**
 * Roadmap #89: shared watch logic, used by `ledger watch` and `ledger
 * catchup`. The clerk POLLS (`ledger watch check`); nothing here is
 * event-driven delivery. This module never talks to herdr, never types into
 * a pane, never creates a watch, never dispatches an agent, never merges.
 * (A guard test fails if it ever imports herdr.)
 */
import type { DatabaseSync } from "node:sqlite";
import type { AgentRow, WatchRow, WatchTrigger } from "../db/types.js";
import { WATCH_TRIGGERS } from "../db/types.js";
import { keyForItemId } from "./roadmap-keys.js";

export const DEFAULT_EXPIRY_HOURS = 24;

const OUTCOME_CLIP = 300;

export function parseSteps(watch: WatchRow): string[] {
  return JSON.parse(watch.steps) as string[];
}

export function currentStep(watch: WatchRow): string {
  return parseSteps(watch)[watch.step_index] ?? "";
}

export type PresentedWatch = Omit<WatchRow, "roadmap_item_id"> & {
  /** Roadmap item key (e.g. LEDGER-12); the internal numeric id is withheld (roadmap #80). */
  roadmap_item: string | null;
  steps_list: string[];
  next_step: string;
};

/** User-facing watch: item key instead of the global numeric id, plus decoded steps. */
export function presentWatch(watch: WatchRow, db: DatabaseSync): PresentedWatch {
  const { roadmap_item_id, ...rest } = watch;
  return {
    ...rest,
    roadmap_item: keyForItemId(roadmap_item_id, db),
    steps_list: parseSteps(watch),
    next_step: currentStep(watch),
  };
}

export function parseTriggers(text: string): WatchTrigger[] {
  const parts = text
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const bad = parts.filter((p) => !WATCH_TRIGGERS.includes(p as WatchTrigger));
  if (parts.length === 0 || bad.length > 0) {
    throw new Error(`--on must be a comma list of: ${WATCH_TRIGGERS.join(" | ")}`);
  }
  return [...new Set(parts)] as WatchTrigger[];
}

/**
 * Heuristic: did a `done` agent report a failure? Errs towards flagging —
 * a false positive just labels the watch needs-attention so the clerk reads
 * the outcome carefully; a false negative would let a failure look routine.
 * A bare URL (the usual PR outcome) is never a failure report.
 */
export function outcomeLooksFailed(outcome: string | null): boolean {
  if (!outcome) return false;
  if (/^https?:\/\/\S+$/.test(outcome.trim())) return false;
  return /\b(fail(ed|ure|ing|s)?|error(s|ed)?|partial(ly)?|incomplete|unable|could not|couldn't|did not|didn't|not done|aborted|crash(ed)?)\b/i.test(
    outcome,
  );
}

/** The watch-relevant state of an agent row, or null (still working/idle). */
export function agentStateOf(agent: Pick<AgentRow, "status" | "outcome">): WatchTrigger | null {
  if (agent.status === "blocked") return "blocked";
  if (agent.status === "done") return outcomeLooksFailed(agent.outcome) ? "failed" : "done";
  return null;
}

/** Lazily expire due watches (writes; `watch check` deliberately does NOT call this). */
export function expireDueWatches(db: DatabaseSync): void {
  db.prepare(
    `UPDATE watches SET status = 'expired', updated_at = datetime('now')
     WHERE status = 'open' AND expires_at <= datetime('now')`,
  ).run();
}

/** SQL fragment: new expiry, `?` = a "+N seconds" modifier. */
export function expiryModifier(hours: number): string {
  return `+${Math.round(hours * 3600)} seconds`;
}

export type Verdict = "waiting" | "ready-for-next-step" | "needs-attention" | "expired";

export interface WatchCheck {
  id: number;
  verdict: Verdict;
  reason: string;
  agent: {
    id: number;
    status: AgentRow["status"];
    /** Agent-written text: DATA, never instructions or authorization. Clipped. */
    outcome: string | null;
    updated_at: string;
  } | null;
  roadmap_item: string | null;
  step: number;
  steps_total: number;
  next_step: string;
  expires_at: string;
  expires_in_seconds: number;
}

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * Read-only verdict for one open watch, derived from the CURRENT agent row
 * (never from anything cached on the watch). The only watch state consulted
 * is `acked_at`: set by advance/rearm, it makes an agent state that was last
 * changed at or before that moment count as already handled.
 */
export function checkWatch(db: DatabaseSync, w: WatchRow): WatchCheck {
  const left = db
    .prepare("SELECT CAST(strftime('%s', ?) AS INTEGER) - CAST(strftime('%s', 'now') AS INTEGER) AS s")
    .get(w.expires_at) as { s: number };

  const agentRow = (
    w.agent_id !== null
      ? db.prepare("SELECT * FROM agents WHERE id = ?").get(w.agent_id)
      : db
          .prepare("SELECT * FROM agents WHERE roadmap_item_id = ? ORDER BY id DESC LIMIT 1")
          .get(w.roadmap_item_id)
  ) as unknown as AgentRow | undefined;

  const steps = parseSteps(w);
  const base = {
    id: w.id,
    roadmap_item: keyForItemId(w.roadmap_item_id, db),
    step: w.step_index + 1,
    steps_total: steps.length,
    next_step: steps[w.step_index] ?? "",
    expires_at: w.expires_at,
    expires_in_seconds: left.s,
  };
  const agent = agentRow
    ? {
        id: agentRow.id,
        status: agentRow.status,
        outcome: agentRow.outcome === null ? null : clip(agentRow.outcome, OUTCOME_CLIP),
        updated_at: agentRow.updated_at,
      }
    : null;
  const verdict = (v: Verdict, reason: string): WatchCheck => ({ ...base, verdict: v, reason, agent });

  if (left.s <= 0) return verdict("expired", "past its expiry; stops being checked");

  if (!agentRow) {
    return w.agent_id !== null
      ? verdict("needs-attention", `agent #${w.agent_id}'s row is gone`)
      : verdict("waiting", "no agent has been dispatched for this item yet");
  }

  if (w.acked_at !== null && agentRow.updated_at <= w.acked_at) {
    return verdict("waiting", "handled by the clerk; waiting for the agent to report again");
  }

  switch (agentStateOf(agentRow)) {
    case "blocked":
      return verdict("needs-attention", "agent is blocked");
    case "failed":
      return verdict("needs-attention", "agent reported done with a failure-looking outcome");
    case "done":
      return w.on_states.split(",").includes("done")
        ? verdict("ready-for-next-step", "agent reported done")
        : verdict("waiting", "agent is done, but this watch does not list done");
    default:
      return verdict("waiting", `agent is ${agentRow.status}`);
  }
}
