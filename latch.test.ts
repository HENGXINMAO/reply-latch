import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { ReplyLatch, Invalid, Conflict } from "./latch.ts";
import { lab } from "./server.ts";

function memory(t: TestContext) {
  const db = new ReplyLatch(":memory:");
  t.after(() => db.close());
  return db;
}
function tmp(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "reply-latch-"));
  t.after(() =>
    rmSync(folder, { force: true, recursive: true, maxRetries: 3 }),
  );
  return join(folder, "test.sqlite");
}
function ready(db: ReplyLatch, id: string) {
  db.begin("room", id);
  db.finish("room", id, "Reply " + id);
}
function bodies(db: ReplyLatch) {
  return db.history("room").map((x) => x.body);
}
test("a correction after generation invalidates the prepared reply", (t) => {
  const db = memory(t);
  db.accept("room", "1", "Tuesday");
  ready(db, "a");
  db.accept("room", "2", "Thursday");
  assert.equal(db.publish("room", "a").phase, "stale");
  assert.deepEqual(bodies(db), ["Tuesday", "Thursday"]);
  const snap = db.begin("room", "b");
  assert.deepEqual(
    snap.inputs.map((i) => i.body),
    ["Tuesday", "Thursday"],
  );
  db.finish("room", "b", "Thursday confirmed");
  assert.equal(db.publish("room", "b").phase, "posted");
  assert.deepEqual(bodies(db), ["Tuesday", "Thursday", "Thursday confirmed"]);
  assert.throws(() => db.begin("room", "c"), Conflict);
});
test("input during generation cannot be hidden by a late finish", (t) => {
  const db = memory(t);
  db.accept("room", "1", "First");
  db.begin("room", "a");
  db.accept("room", "2", "Second");
  db.finish("room", "a", "Early answer");
  assert.equal(db.publish("room", "a").phase, "stale");
  assert.equal(db.inspect("room").after, 0);
});
test("unique message keys preserve repeated text and detect collisions", (t) => {
  const db = memory(t);
  assert.deepEqual(db.accept("room", "1", "🐋"), { at: 1, replay: false });
  ready(db, "a");
  assert.deepEqual(db.accept("room", "1", "🐋"), { at: 1, replay: true });
  assert.throws(() => db.accept("room", "1", "different"), Conflict);
  assert.equal(db.publish("room", "a").phase, "posted");
  db.accept("room", "2", "🐋");
  assert.deepEqual(
    db.begin("room", "b").inputs.map((i) => i.at),
    [2],
  );
});
test("replayed begins return the frozen interval", (t) => {
  const db = memory(t);
  db.accept("room", "1", "one");
  const old = db.begin("room", "a");
  db.accept("room", "2", "two");
  assert.deepEqual(db.begin("room", "a"), old);
  assert.throws(() => db.publish("room", "a"), Conflict);
  db.finish("room", "a", "done");
  assert.throws(() => db.finish("room", "a", "other"), Conflict);
  assert.equal(db.finish("room", "a", "done").phase, "ready");
});
test("competing drafts, terminal retries and the next batch", (t) => {
  const db = memory(t);
  db.accept("room", "1", "one");
  ready(db, "a");
  ready(db, "b");
  assert.equal(db.publish("room", "b").phase, "posted");
  assert.equal(db.publish("room", "a").phase, "lost");
  db.accept("room", "2", "two");
  assert.deepEqual(db.publish("room", "a"), { phase: "lost", replay: true });
  assert.deepEqual(db.publish("room", "b"), { phase: "posted", replay: true });
  assert.equal(db.begin("room", "c").draft.after, 1);
  ready(db, "c");
  db.publish("room", "c");
  assert.deepEqual(bodies(db), ["one", "Reply b", "two", "Reply c"]);
});
test("threads share keys but never private drafts", (t) => {
  const db = memory(t);
  db.accept("room", "1", "one");
  ready(db, "a");
  db.accept("other", "1", "second");
  assert.throws(() => db.publish("other", "a"), Invalid);
  db.begin("other", "a");
  db.finish("other", "a", "private");
  db.publish("other", "a");
  assert.deepEqual(bodies(db), ["one"]);
  assert.equal(db.inspect("room").drafts[0].body, "Reply a");
  assert.equal(db.publish("room", "a").phase, "posted");
});
test("invalid values leave the inbox empty", (t) => {
  const db = memory(t);
  for (const id of ["", "bad\n", "x".repeat(101), "t x"])
    assert.throws(() => db.accept("room", id, "ok"), Invalid);
  for (const body of ["", "  ", "a\0b", "\ud800", "鲸".repeat(3000)])
    assert.throws(() => db.accept("room", "x", body), Invalid);
  assert.deepEqual(bodies(db), []);
});
test("reopening a file preserves unfinished and decided work", (t) => {
  const path = tmp(t);
  let db = new ReplyLatch(path);
  db.accept("room", "1", "one");
  ready(db, "a");
  db.close();
  db = new ReplyLatch(path);
  assert.equal(db.begin("room", "a").draft.phase, "ready");
  assert.equal(db.publish("room", "a").phase, "posted");
  db.close();
  db = new ReplyLatch(path);
  assert.deepEqual(db.publish("room", "a"), { phase: "posted", replay: true });
  assert.deepEqual(bodies(db), ["one", "Reply a"]);
  db.close();
});
test("a failed SQL write rolls back the decision and leaves a retryable draft", (t) => {
  const path = tmp(t);
  const db = new ReplyLatch(path);
  const other = new DatabaseSync(path);
  try {
    db.accept("room", "1", "one");
    ready(db, "a");
    other.exec(
      "CREATE TRIGGER interrupt BEFORE UPDATE ON rl_drafts BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    assert.throws(() => db.publish("room", "a"), /injected/);
    assert.equal(db.inspect("room").drafts[0].phase, "ready");
    assert.deepEqual(bodies(db), ["one"]);
    other.exec("DROP TRIGGER interrupt");
    assert.equal(db.publish("room", "a").phase, "posted");
  } finally {
    other.close();
    db.close();
  }
});
async function race(path: string, ops: string[]) {
  const gate = new SharedArrayBuffer(4);
  const workers = ops.map(
    (op) =>
      new Worker(new URL("./contender.ts", import.meta.url), {
        workerData: { op, path, gate },
      }),
  );
  try {
    const started = await Promise.all(workers.map((w) => once(w, "message")));
    assert.ok(started.every(([v]) => v === "ready"));
    const done = Promise.all(workers.map((w) => once(w, "message")));
    const a = new Int32Array(gate);
    Atomics.store(a, 0, 1);
    Atomics.notify(a, 0);
    return (await done).map(([value]) => value);
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
}
test("four independent connections compete for one local reply", async (t) => {
  const path = tmp(t),
    db = new ReplyLatch(path);
  try {
    db.accept("room", "m1", "one");
    ready(db, "a");
    ready(db, "b");
    const verdicts = await race(path, ["a", "b", "a", "b"]);
    assert.equal(
      verdicts.filter((x) => x.phase === "posted" && !x.replay).length,
      1,
    );
    assert.equal(
      verdicts.filter((x) => x.phase === "lost" && !x.replay).length,
      1,
    );
    assert.equal(verdicts.filter((x) => x.replay).length, 2);
    assert.equal(db.history("room").length, 2);
  } finally {
    db.close();
  }
});
test("a correction racing publication serializes to one of two histories", async (t) => {
  const path = tmp(t),
    db = new ReplyLatch(path);
  try {
    db.accept("room", "m1", "one");
    ready(db, "a");
    const [result] = await race(path, ["a", "input"]);
    if (result.phase === "posted")
      assert.deepEqual(bodies(db), ["one", "Reply a", "Correction"]);
    else {
      assert.equal(result.phase, "stale");
      assert.deepEqual(bodies(db), ["one", "Correction"]);
    }
    assert.equal(db.begin("room", "b").inputs.at(-1)?.body, "Correction");
  } finally {
    db.close();
  }
});
function* orders(
  prefix: string,
  a: number,
  b: number,
  m: number,
): Generator<string> {
  if (!a && !b && !m) yield prefix;
  if (a) yield* orders(prefix + "a", a - 1, b, m);
  if (b) yield* orders(prefix + "b", a, b - 1, m);
  if (m) yield* orders(prefix + "m", a, b, m - 1);
}
test("all 140 interleavings preserve the input batch for each visible reply", (t) => {
  const db = memory(t);
  let count = 0;
  for (const order of orders("", 3, 3, 1)) {
    const room = String(++count);
    db.accept(room, "1", "first");
    const state = new Map<string, number>(),
      snapshots = new Map<string, string[]>();
    for (const k of order) {
      if (k === "m") {
        db.accept(room, "2", "next");
        continue;
      }
      const step = state.get(k) ?? 0;
      state.set(k, step + 1);
      if (step === 0) {
        try {
          snapshots.set(
            k,
            db.begin(room, k).inputs.map((x) => x.body),
          );
        } catch (error) {
          if (!(error instanceof Conflict)) throw error;
        }
      } else if (snapshots.has(k)) {
        if (step === 1) db.finish(room, k, k);
        else db.publish(room, k);
      }
    }
    const pending: string[] = [];
    const lines = db.history(room);
    assert.deepEqual(
      lines.filter((x) => x.role === "user").map((x) => x.body),
      ["first", "next"],
    );
    for (const line of lines) {
      if (line.role === "user") pending.push(line.body);
      else {
        assert.ok(pending.length);
        assert.deepEqual(snapshots.get(line.id), pending, order);
        pending.length = 0;
      }
    }
    if (pending.length)
      assert.deepEqual(
        db.begin(room, "last").inputs.map((i) => i.body),
        pending,
      );
    else assert.throws(() => db.begin(room, "last"), Conflict);
  }
  assert.equal(count, 140);
});
test("lab HTTP validates requests, then exposes a committed transcript", async (t) => {
  const db = memory(t);
  const server = lab(db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = "http://127.0.0.1:" + addr.port;
    const post = (body: string, origin = base, mime = "application/json") =>
      fetch(base + "/lab", {
        method: "POST",
        body,
        headers: { "content-type": mime, origin },
      });
    assert.equal((await fetch(base + "/")).status, 200);
    assert.equal((await fetch(base + "/latch.ts")).status, 404);
    assert.equal((await fetch(base + "/lab")).status, 405);
    assert.equal((await post("{}", "https://example.org")).status, 403);
    assert.equal((await post("{}", base, "text/plain")).status, 415);
    for (const value of ["{}", "[]", "x", " ".repeat(65537)])
      assert.equal((await post(value)).status, 400);
    const send = (op: string, body?: string) =>
      post(JSON.stringify({ op, id: "x", thread: "room", body }));
    assert.equal((await send("begin")).status, 409);
    await send("accept", "Question");
    await send("begin");
    await send("finish", "Answer");
    assert.deepEqual(bodies(db), ["Question"]);
    const committed = await send("publish");
    assert.equal(committed.status, 200);
    assert.deepEqual(bodies(db), ["Question", "Answer"]);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
