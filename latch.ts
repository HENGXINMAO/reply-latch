import { DatabaseSync } from "node:sqlite";

export type Phase = "working" | "ready" | "posted" | "stale" | "lost";
export type Draft = {
  id: string;
  after: number;
  through: number;
  phase: Phase;
  body: string | null;
};
export type Line = {
  role: "user" | "assistant";
  at: number;
  id: string;
  body: string;
};
export type Input = { at: number; id: string; body: string };

export class Invalid extends Error {}
export class Conflict extends Error {}

function key(value: string) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]{1,100}$/.test(value)) {
    throw new Invalid(
      "Use 1–100 letters, digits, dots, underscores, colons or hyphens for IDs.",
    );
  }
}

function text(value: string) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    !value.isWellFormed() ||
    value.includes("\0") ||
    Buffer.byteLength(value) > 8192
  ) {
    throw new Invalid(
      "Use nonempty UTF-8 text without NUL, at most 8192 bytes.",
    );
  }
}

// Keep transaction bodies synchronous. Model calls run outside the database.
export class ReplyLatch {
  #db: DatabaseSync;
  constructor(path: string) {
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    try {
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS rl_inbox(
          thread TEXT NOT NULL, at INTEGER NOT NULL CHECK(at > 0),
          id TEXT NOT NULL, body TEXT NOT NULL,
          PRIMARY KEY(thread,at), UNIQUE(thread,id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS rl_drafts(
          serial INTEGER PRIMARY KEY,
          thread TEXT NOT NULL, id TEXT NOT NULL,
          base INTEGER NOT NULL CHECK(base >= 0), last INTEGER NOT NULL CHECK(last > base),
          phase TEXT NOT NULL CHECK(phase IN ('working','ready','posted','stale','lost')),
          body TEXT,
          CHECK ((phase='working') = (body IS NULL)),
          UNIQUE(thread,id),
          FOREIGN KEY(thread,last) REFERENCES rl_inbox(thread,at)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS rl_one_winner ON rl_drafts(thread,base)
          WHERE phase='posted';
        CREATE UNIQUE INDEX IF NOT EXISTS rl_posted ON rl_drafts(thread,last)
          WHERE phase='posted';
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  #tx<T>(write: boolean, body: () => T): T {
    this.#db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      const result = body();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #cursor(thread: string) {
    return this.#db
      .prepare(
        `
      SELECT coalesce((SELECT max(last) FROM rl_drafts WHERE thread=? AND phase='posted'),0) AS "after",
             coalesce((SELECT max(at) FROM rl_inbox WHERE thread=?),0) AS through
    `,
      )
      .get(thread, thread) as { after: number; through: number };
  }

  #find(thread: string, id: string) {
    return this.#db
      .prepare(
        'SELECT id,base AS "after",last AS through,phase,body FROM rl_drafts WHERE thread=? AND id=?',
      )
      .get(thread, id) as Draft | undefined;
  }

  #require(thread: string, id: string) {
    const draft = this.#find(thread, id);
    if (!draft) throw new Invalid("Unknown draft in this thread.");
    return draft;
  }

  accept(thread: string, id: string, body: string) {
    key(thread);
    key(id);
    text(body);
    return this.#tx(true, () => {
      const old = this.#db
        .prepare("SELECT at,body FROM rl_inbox WHERE thread=? AND id=?")
        .get(thread, id);
      if (old) {
        if (old.body !== body)
          throw new Conflict("Message ID reused with different text.");
        return { at: Number(old.at), replay: true };
      }
      const at = this.#cursor(thread).through + 1;
      this.#db
        .prepare("INSERT INTO rl_inbox(thread,at,id,body) VALUES (?,?,?,?)")
        .run(thread, at, id, body);
      return { at, replay: false };
    });
  }

  // Explicit attempt IDs let a client recover the same snapshot after a timeout.
  begin(thread: string, id: string) {
    key(thread);
    key(id);
    return this.#tx(true, () => {
      let draft = this.#find(thread, id);
      if (!draft) {
        const { after, through } = this.#cursor(thread);
        if (after === through) throw new Conflict("No unanswered messages.");
        this.#db
          .prepare(
            "INSERT INTO rl_drafts(thread,id,base,last,phase) VALUES (?,?,?,?,'working')",
          )
          .run(thread, id, after, through);
        draft = this.#require(thread, id);
      }
      const inputs = this.#db
        .prepare(
          "SELECT at,id,body FROM rl_inbox WHERE thread=? AND at>? AND at<=? ORDER BY at",
        )
        .all(thread, draft.after, draft.through) as Input[];
      return { draft, inputs };
    });
  }

  finish(thread: string, id: string, body: string): Draft {
    key(thread);
    key(id);
    text(body);
    return this.#tx(true, () => {
      const d = this.#require(thread, id);
      if (d.phase !== "working") {
        if (d.body !== body)
          throw new Conflict("Draft already has different text.");
        return d;
      }
      this.#db
        .prepare(
          "UPDATE rl_drafts SET phase='ready',body=? WHERE thread=? AND id=?",
        )
        .run(body, thread, id);
      return this.#require(thread, id);
    });
  }

  publish(thread: string, id: string) {
    key(thread);
    key(id);
    return this.#tx(true, () => {
      const d = this.#require(thread, id);
      if (d.phase === "working") throw new Conflict("Finish the draft first.");
      if (d.phase !== "ready") return { phase: d.phase, replay: true };
      const cursor = this.#cursor(thread);
      // The same row becomes the assistant line. There is no send after this check.
      const phase =
        cursor.through !== d.through
          ? "stale"
          : cursor.after !== d.after
            ? "lost"
            : "posted";
      this.#db
        .prepare("UPDATE rl_drafts SET phase=? WHERE thread=? AND id=?")
        .run(phase, thread, id);
      return { phase, replay: false };
    });
  }

  history(thread: string) {
    key(thread);
    return this.#db
      .prepare(
        `
      SELECT role,at,id,body FROM (
        SELECT 'user' AS role, at, id, body FROM rl_inbox WHERE thread=?
        UNION ALL
        SELECT 'assistant' AS role,last AS at,id,body FROM rl_drafts WHERE thread=? AND phase='posted'
      ) ORDER BY at, CASE role WHEN 'user' THEN 0 ELSE 1 END
    `,
      )
      .all(thread, thread) as Line[];
  }

  // Operator data includes unpublished drafts. Never use it as a chat response.
  inspect(thread: string) {
    key(thread);
    return this.#tx(false, () => {
      const drafts = this.#db
        .prepare(
          'SELECT id,base AS "after",last AS through,phase,body FROM rl_drafts WHERE thread=? ORDER BY serial',
        )
        .all(thread) as Draft[];
      return { ...this.#cursor(thread), history: this.history(thread), drafts };
    });
  }
}
