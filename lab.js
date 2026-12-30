const $ = (id) => document.getElementById(id);
const make = (tag, label, cls) => {
  const node = document.createElement(tag);
  if (label !== null) node.textContent = label;
  if (cls) node.className = cls;
  return node;
};
let thread,
  view,
  busy = false;
const edits = new Map();
let pendingMessage, pendingWorker;
const uid = () => crypto.randomUUID();
const name = (i) => (i < 26 ? String.fromCharCode(65 + i) : String(i + 1));
const hint =
  "Try publishing worker A after the correction. Then finish and publish worker B.";
const results = {
  stale: "A newer message arrived. This draft stays out of the conversation.",
  lost: "Another worker already answered this batch. This draft stays private.",
  posted: "The reply is now in the conversation.",
};
function note(text, style = "") {
  $("notice").className = style;
  $("notice").textContent = text;
}

async function request(op, id, body) {
  const res = await fetch("/lab", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op, thread, id, body }),
  });
  const data = await res.json();
  if (!res.ok) throw Error(data.error);
  view = data.view;
  return data.result;
}
function controls() {
  document.querySelector("main").setAttribute("aria-busy", String(busy));
  for (const b of document.querySelectorAll("button,input,textarea"))
    b.disabled = busy;
  $("begin").disabled = busy || !view || view.through === view.after;
  $("save").disabled = $("send").disabled = busy || !view;
  $("refresh").disabled = busy || !thread;
}
async function run(task) {
  if (busy) return;
  busy = true;
  controls();
  try {
    await task();
  } catch (e) {
    note(e.message + " Refresh before retrying.", "warn");
  } finally {
    if (view) render();
    busy = false;
    controls();
  }
}
async function start(example, existing) {
  thread = existing || uid();
  history.replaceState(null, "", "#" + thread);
  view = null;
  pendingMessage = pendingWorker = null;
  edits.clear();
  $("drafts").replaceChildren();
  $("history").replaceChildren();
  $("thread").textContent = "Thread / " + thread.slice(0, 8);
  $("message").value = "";
  if (example) {
    await request(
      "accept",
      "u-1",
      "Can you draft an invite for Tuesday at 10?",
    );
    await request("begin", "a");
    await request(
      "finish",
      "a",
      "Draft invite · Tuesday at 10:00. Does that work for everyone?",
    );
    await request("accept", "u-2", "Correction — Thursday at 11, please.");
    await request("begin", "b");
    note(hint);
  } else {
    await request("read");
    note(
      view.through
        ? "Thread loaded. Refresh to see writes from other tabs."
        : "Send a message, then start one or more workers.",
    );
  }
}
function render() {
  $("received").textContent = view.through;
  $("answered").textContent = view.after;
  const pending = view.through - view.after;
  $("pending").textContent = pending ? pending + " pending" : "Up to date";
  $("pending").className = "badge " + (pending ? "" : "done");
  const list = $("history");
  list.replaceChildren();
  if (!view.history.length) list.append(make("p", "No messages yet.", "empty"));
  for (const item of view.history) {
    const box = make("div", null, "message " + item.role);
    box.append(
      make(
        "small",
        (item.role === "user" ? "User · #" : "Assistant · through #") + item.at,
      ),
      make("p", item.body),
    );
    list.append(box);
  }
  list.scrollTop = list.scrollHeight;
  const workers = $("drafts");
  workers.replaceChildren();
  if (!view.drafts.length)
    workers.append(
      make("p", "Start a worker to capture all unanswered messages.", "empty"),
    );
  view.drafts.forEach((d, i) => {
    const title = "Worker " + name(i);
    const card = make("article", null, d.phase);
    const head = make("div", null, "worker-title");
    head.append(make("h3", title), make("span", d.phase, "phase"));
    const range =
      d.after + 1 === d.through
        ? "#" + d.through
        : "#" + (d.after + 1) + " – #" + d.through;
    const info = make("div", "Snapshot " + range, "snapshot");
    const live = d.phase === "ready" || d.phase === "working";
    if (live && d.through !== view.through)
      info.append(make("b", "New input since snapshot"));
    else if (live && d.after !== view.after)
      info.append(make("b", "Batch already answered"));
    card.append(head, info);
    const action = make("button", null, "action");
    if (d.phase === "working") {
      const editor = make("textarea");
      editor.setAttribute("aria-label", title + " draft");
      editor.rows = 2;
      editor.maxLength = 2000;
      editor.placeholder = "Type the reply this worker generated";
      if (d.id === "b" && !edits.has(d.id))
        edits.set(
          d.id,
          "Draft invite · Thursday at 11:00. Does that work for everyone?",
        );
      editor.value = edits.get(d.id) ?? "";
      editor.oninput = () => edits.set(d.id, editor.value);
      card.append(editor);
      action.textContent = "Finish draft";
      action.onclick = () =>
        run(async () => {
          await request("finish", d.id, editor.value);
          edits.delete(d.id);
          note(title + " is ready. Publish to check the latest messages.");
        });
    } else {
      card.append(make("p", d.body, "draft"));
      action.textContent =
        d.phase === "ready" ? "Publish reply" : "Retry publish";
      action.onclick = () =>
        run(async () => {
          const r = await request("publish", d.id);
          const message = r.replay
            ? "Original result · " + r.phase + ". No new reply written."
            : results[r.phase];
          note(title + " · " + message, r.phase === "posted" ? "ok" : "warn");
        });
      if (d.phase === "ready") action.classList.add("primary");
    }
    action.setAttribute("aria-label", title + " · " + action.textContent);
    const bar = make("div", null, "foot");
    bar.append(
      make(
        "small",
        live
          ? "Private draft"
          : d.phase === "posted"
            ? "Visible in chat"
            : "Withheld",
      ),
      action,
    );
    card.append(bar);
    workers.append(card);
  });
}
$("composer").onsubmit = (e) => {
  e.preventDefault();
  const value = $("message").value;
  if (!value.trim()) return;
  run(async () => {
    if (pendingMessage?.value !== value) pendingMessage = { id: uid(), value };
    await request("accept", pendingMessage.id, value);
    pendingMessage = null;
    $("message").value = "";
    note("Message received. Start a worker to include the latest input.");
  });
};
$("begin").onclick = () =>
  run(async () => {
    pendingWorker ??= uid();
    await request("begin", pendingWorker);
    pendingWorker = null;
    note("Snapshot captured. Write a draft and finish it before publishing.");
    requestAnimationFrame(() => {
      $("drafts").scrollTop = $("drafts").scrollHeight;
    });
  });
$("refresh").onclick = () =>
  run(async () => {
    await request("read");
    note("Read the latest committed state.");
  });
$("fresh").onclick = () => run(() => start(false));
$("demo").onclick = () => run(() => start(true));
$("save").onclick = () => {
  const a = make("a");
  a.href = URL.createObjectURL(
    new Blob([JSON.stringify(view, null, 2)], { type: "application/json" }),
  );
  a.download = "reply-latch.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
};
const initial = location.hash.slice(1);
window.addEventListener("hashchange", () => location.reload());
run(() => start(!initial, initial));
