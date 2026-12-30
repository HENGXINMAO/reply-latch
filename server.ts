import { createServer, type IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { ReplyLatch, Invalid, Conflict } from "./latch.ts";

const assets = new Map([
  ["/", ["text/html", "index.html"]],
  ["/lab.css", ["text/css", "lab.css"]],
  ["/lab.js", ["text/javascript", "lab.js"]],
]);

async function parse(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new Invalid("Payload too large.");
    chunks.push(chunk);
  }
  try {
    const raw = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    );
    if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw;
  } catch {
    /* report one stable input error */
  }
  throw new Invalid("Expected a JSON object.");
}

function command(store: ReplyLatch, command: Record<string, string>) {
  const { op, thread, id, body } = command;
  switch (op) {
    case "read":
      return null;
    case "accept":
      return store.accept(thread, id, body);
    case "begin":
      return store.begin(thread, id).draft;
    case "finish":
      return store.finish(thread, id, body);
    case "publish":
      return store.publish(thread, id);
    default:
      throw new Invalid("Unknown operation.");
  }
}

// This is a single-operator demonstration, including its private draft view.
export function lab(store: ReplyLatch) {
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(value));
    };
    const host = "127.0.0.1:" + req.socket.localPort;
    if (
      req.headers.host !== host ||
      (req.headers.origin !== undefined &&
        req.headers.origin !== "http://" + host)
    )
      return reply(403, { error: "Loopback only." });
    const file = assets.get(req.url ?? "");
    try {
      if (req.method === "GET" && file) {
        const data = readFileSync(new URL(file[1], import.meta.url));
        res.writeHead(200, { "Content-Type": file[0] + "; charset=utf-8" });
        res.end(data);
        return;
      }
      if (req.url !== "/lab") return reply(404, { error: "No such route." });
      if (req.method !== "POST") return reply(405, { error: "Use POST." });
      if (
        req.headers["content-type"]?.split(";")[0].trim() !== "application/json"
      )
        return reply(415, { error: "Use JSON." });
      const input = await parse(req);
      const result = command(store, input);
      reply(200, { result, view: store.inspect(input.thread) });
    } catch (error) {
      if (error instanceof Invalid || error instanceof Conflict) {
        reply(error instanceof Invalid ? 400 : 409, { error: error.message });
      } else
        reply(500, {
          error:
            "Storage or asset error. Check the current state before retrying.",
        });
    }
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 4367);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Invalid port.");
  const store = new ReplyLatch(process.argv[2] ?? ":memory:");
  const server = lab(store);
  server.listen(port, "127.0.0.1", () => {
    const a = server.address();
    if (a && typeof a === "object")
      console.log("Reply Latch at http://127.0.0.1:" + a.port);
  });
  server.on("close", () => store.close());
  process.once("SIGINT", () => server.close());
}
