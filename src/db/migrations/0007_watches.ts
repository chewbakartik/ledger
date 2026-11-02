import type { Migration } from "./types.js";

export const migration0007Watches: Migration = {
  version: 7,
  name: "watches",
  sql: `
    -- Roadmap #89 (clerk follow-through): the database, not the clerk's
    -- memory, holds "what happens next" for a series of tasks. A watch names
    -- an agent and/or roadmap item, the states of interest, and the ordered
    -- step list (a chain's length bounds the work). The clerk POLLS with
    -- 'ledger watch check' (read-only); nothing here types into a pane,
    -- dispatches an agent or merges anything -- see DECISIONS.md.
    CREATE TABLE watches (
      id                  INTEGER PRIMARY KEY,
      project_id          INTEGER NOT NULL REFERENCES projects(id),
      agent_id            INTEGER REFERENCES agents(id),
      -- internal roadmap id (stable across project-code changes); users see the key.
      roadmap_item_id     INTEGER REFERENCES roadmap(id),
      -- comma-separated subset of done|blocked|failed. blocked and failed
      -- always need the clerk's attention regardless of this list.
      on_states           TEXT NOT NULL DEFAULT 'done,blocked,failed',
      -- JSON array of step instructions, in order; steps[step_index] is the
      -- instruction for the next step.
      steps               TEXT NOT NULL,
      step_index          INTEGER NOT NULL DEFAULT 0,
      -- 'pre-authorized' only if the human approved the whole series up
      -- front (clerk gate C6); NULL means each dispatch needs its own
      -- user-explicit green light.
      authorization_basis TEXT
        CHECK (authorization_basis IS NULL OR authorization_basis = 'pre-authorized'),
      status              TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'fired', 'expired', 'cancelled')),
      -- Set by advance/rearm: agent state last changed at or before this is
      -- already handled by the clerk and is ignored by 'watch check' (the
      -- watcher freezes done/blocked rows, so a just-unblocked agent's row
      -- still reads 'blocked' until it next reports).
      acked_at            TEXT,
      expiry_surfaced_at  TEXT,
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at          TEXT NOT NULL,
      fired_at            TEXT,
      updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (agent_id IS NOT NULL OR roadmap_item_id IS NOT NULL)
    );
    CREATE INDEX idx_watches_status ON watches(status);
  `,
  down: "DROP TABLE watches;",
};
