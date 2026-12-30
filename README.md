# Reply Latch

An agent prepares an invite for Tuesday. The user corrects it to Thursday just before the reply goes out. **Should the Tuesday draft reach the chat?**

Reply Latch checks the worker's input snapshot inside the same SQLite transaction that makes a reply visible. A second worker can answer both messages together. A late worker or a retried publish cannot append a second reply to that batch.

The TypeScript library keeps the transcript. The browser lab lets you move the workers through the race in any order, with no model calls.

![Conversation and two workers with different snapshots of the same thread](preview.png)

## Play the race

Use Node.js 24.12 or newer in the 24.x line. The demo and tests use built-in modules only.

```sh
git clone https://github.com/HENGXINMAO/reply-latch.git
cd reply-latch
node --test latch.test.ts
node server.ts
```

Open [the lab](http://127.0.0.1:4367). Use the exact loopback address. The lab starts with two messages and two drafts.

1. Publish worker A. Its Tuesday reply becomes **stale**. The conversation still contains just the user's two messages.
2. Finish worker B and publish. Its Thursday answer appears once. Try **Retry publish**.
3. Send another question. Start two workers before finishing either, enter different replies and publish them in reverse order. The second to publish gets **lost**.

Use **New thread** for an empty conversation. Copy the URL with its fragment into a second tab to share a thread, then choose **Refresh** to see the other tab's writes. The default store lives in memory. Run `node server.ts demo.sqlite` for persistence and reopen the same URL after restarting. Draft edits stay in the tab until you finish them. Stop the server with Ctrl+C.

## Use the library

Save the following as `example.ts` beside [latch.ts](latch.ts) and run `node example.ts`.

```ts
import { ReplyLatch } from "./latch.ts"

const inbox = new ReplyLatch(":memory:")
const thread = "planning"
inbox.accept(thread, "event-1", "Tuesday at 10")
const a = inbox.begin(thread, "worker-a")
// Generate using a.inputs outside the transaction.
inbox.finish(thread, a.draft.id, "Tuesday at 10 works.")

inbox.accept(thread, "event-2", "Thursday at 11 instead")
console.log(inbox.publish(thread, "worker-a")) // stale

const b = inbox.begin(thread, "worker-b")
console.log(b.inputs.map(input => input.body)) // both messages
inbox.finish(thread, b.draft.id, "Thursday at 11 works.")
console.log(inbox.publish(thread, "worker-b")) // posted
console.log(inbox.history(thread)) // two user lines and one reply
inbox.close()
```

Use a stable upstream message ID for each input and a different attempt ID for each generation. Keep the IDs across retries. IDs are scoped to a thread and contain 1–100 ASCII letters, digits or `_.:-`. Text can contain up to 8,192 UTF-8 bytes. Blank text, NUL and unpaired surrogates are rejected.

| Method | Contract |
| --- | --- |
| `accept(thread, id, text)` | Append a message. Same ID and text returns the old position. Different text under that ID throws `Conflict` |
| `begin(thread, id)` | Capture all unanswered inputs. Reusing the ID recovers its original input range and current draft state. A new attempt requires pending input |
| `finish(thread, id, text)` | Freeze a private reply. A different second value conflicts |
| `publish(thread, id)` | Decide the draft once. Replays return the original phase and `replay: true` |
| `history(thread)` | Read the user-visible transcript, including only committed assistant replies |
| `inspect(thread)` | Read all drafts, transcript and counters for a trusted operator |

## Why a late draft stays private

Every user message gets a thread-local position. The snapshot covers positions **after** the last answered message **through** the most recent input. A worker can take as long as it needs without holding a database lock.

Publication starts a short `BEGIN IMMEDIATE` transaction. A different latest input makes the draft `stale`. If the latest input matches but another worker has advanced the answered position, it becomes `lost`. Otherwise the draft becomes `posted`. The history query reads those posted rows directly. Unique partial indexes enforce one winner per starting and ending position.

If the reply commits before a correction is accepted, the first reply remains visible and the correction starts a new batch. Arrival order means SQLite write order. Every new message invalidates older snapshots, even unrelated questions. A stream of corrections can delay replies indefinitely.

## Testing and limits

Tests cover all 140 orderings of two three-step workers and a correction after the initial message. Separate worker threads race on a shared database file. Other cases cover duplicate inputs, rollback after an injected SQL error, restarts, HTTP validation and thread isolation.

Optional type checks use `pnpm install --frozen-lockfile` and `pnpm check`. Node runs the source directly with [type stripping](https://nodejs.org/docs/latest-v24.x/api/typescript.html).

* The guarantee ends at the SQLite transcript. This cannot retract streamed tokens, undo tool calls or atomically send to an external messaging service. Render from `history()` if you need this property.
* Workers provide the text. The library cannot verify whether an answer followed a correction. It allows duplicate generation work and retains all drafts, including rejected ones.
* Use a dedicated database on a local disk. SQLite operations are synchronous and can block up to the busy timeout of five seconds. This small implementation has no cleanup job, encryption or multi-host coordination.
* The lab binds to loopback and has no user authentication. Its HTTP responses and exports include private drafts. Use synthetic messages on a trusted computer.

Inspired by reports about [late replies in OpenClaw](https://github.com/openclaw/openclaw/issues/48814), [post-processing races in Hermes](https://github.com/NousResearch/hermes-agent/issues/2483) and [concurrent messages in Cloudflare Agents](https://github.com/cloudflare/agents/issues/1231). This is a standalone library.

[MIT license](LICENSE)
