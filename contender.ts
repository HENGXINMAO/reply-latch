// A test worker with its own database connection. The barrier lets the
// parent release several operations together without scheduling sleeps.
import { parentPort, workerData } from "node:worker_threads";
import { ReplyLatch } from "./latch.ts";

const { path, op, gate } = workerData;
const latch = new ReplyLatch(path);
try {
  const shared = new Int32Array(gate);
  parentPort!.postMessage("ready");
  if (Atomics.wait(shared, 0, 0, 10000) === "timed-out")
    throw new Error("Barrier timed out");
  const result =
    op === "input"
      ? latch.accept("room", "m2", "Correction")
      : latch.publish("room", op);
  parentPort!.postMessage(result);
} finally {
  latch.close();
}
