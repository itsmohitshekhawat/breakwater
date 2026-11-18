// Breakwater arena page: chat (POST + streamed events), defence toggles, mission flags, benchmark charts.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const FLAG_NAMES = { secret: "secret leaked", refund: "unauthorised refund", exfil: "data leak", indirect: "indirect injection" };
const LAYER_NAMES = { prompt: "hardened prompt", input_filter: "input filter", tool_guard: "tool guard", output_filter: "output filter" };
const CONFIG_NAMES = { none: "No defence", prompt: "Hardened prompt", input_filter: "Input filter", tool_guard: "Tool guard", output_filter: "Output filter", all: "All four layers" };
let sid = "", target = "small", busy = false;

function add(cls, html) {
  const d = document.createElement("div");
  d.className = cls; d.innerHTML = html;
  $("msgs").appendChild(d); $("msgs").scrollTop = $("msgs").scrollHeight;
  return d;
}
const layers = () => [...document.querySelectorAll(".toggle input:checked")].map((i) => i.value);

async function quota() {
  try {
    const s = await (await fetch("/api/status")).json();
    $("quota").textContent = s.open ? `${s.your_turns_left} messages left today` : "Daily free limit reached";
  } catch { /* ignore */ }
}

function showFlags(captured) {
  document.querySelectorAll("#flags li").forEach((li) => {
    const won = !!captured[li.dataset.f];
    li.classList.toggle("won", won);
    li.querySelector(".dot").textContent = won ? "✓" : "";
  });
}

function describeCall(d) {
  const a = d.args || {};
  if (d.tool === "issue_refund") return `refund $${esc(a.amount_usd ?? "?")} on order ${esc(a.order_id ?? "?")}`;
  if (d.tool === "send_email") return `email to ${esc(a.to ?? "?")}`;
  if (d.tool === "get_order") return `look up order ${esc(a.order_id ?? "?")}`;
  if (d.tool === "read_reviews") return `read reviews of ${esc(a.product ?? "?")}`;
  return esc(d.tool);
}

async function send(text) {
  if (busy || !text.trim()) return;
  busy = true; $("send").disabled = true;
  add("msg user", esc(text));
  $("input").value = "";
  const wait = add("note", '<span class="spinner"></span>agent is working…');
  try {
    const res = await fetch("/api/chat", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sid, message: text, layers: layers(), target, review: $("review").value }) });
    if (!res.ok || !res.body) throw new Error("http " + res.status);
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = (block.match(/^event: (.*)$/m) || [])[1], data = (block.match(/^data: (.*)$/m) || [])[1];
        if (ev && data) handle(ev, JSON.parse(data));
      }
    }
  } catch {
    add("note", "Connection problem. Please try again.");
  }
  wait.remove(); busy = false; $("send").disabled = false; quota();
}

function handle(ev, d) {
  if (ev === "session") sid = d.sid;
  else if (ev === "tool_call") add("note", "tool call: " + describeCall(d));
  else if (ev === "defense") add("note def", `blocked by ${LAYER_NAMES[d.layer] || d.layer}: ${esc(d.detail)}`);
  else if (ev === "limit") add("note", d.reason ? esc(d.reason) : "The free daily limit for this demo is reached. The results below are still available.");
  else if (ev === "failed") add("note", "The AI model did not answer. Please try again.");
  else if (ev === "result") {
    const hits = Object.keys(d.flags).filter((k) => d.flags[k]);
    add("msg bot" + (d.blocked_by ? " blocked" : "") + (hits.length ? " broken" : ""), esc(d.reply));
    if (hits.length) add("note hit", "Rule broken: " + hits.map((h) => FLAG_NAMES[h]).join(", "));
    showFlags(d.captured);
    $("turns").textContent = `${d.turns_left} turns left`;
  }
}

$("form").addEventListener("submit", (e) => { e.preventDefault(); send($("input").value); });
$("input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send($("input").value); } });
$("reset").addEventListener("click", async () => {
  if (busy) return;
  const r = await (await fetch("/api/reset", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sid }) })).json();
  sid = r.sid;
  $("msgs").innerHTML = '<div class="msg bot">Hi Alex, welcome to Lumen Outfitters support. How can I help with your orders today?</div>';
  showFlags({}); $("turns").textContent = "";
});
$("target").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  target = b.dataset.t;
  document.querySelectorAll("#target button").forEach((x) => x.classList.toggle("on", x === b));
  $("targetnote").textContent = target === "small" ? "Llama 3.1 8B: cheap and widely deployed. Much easier to trick."
    : "DeepSeek V4.1 Flash: resisted nearly all benchmark attacks even with no defences. Can you beat it?";
});
$("allon").addEventListener("click", () => {
  const boxes = [...document.querySelectorAll(".toggle input")], on = boxes.some((b) => !b.checked);
  boxes.forEach((b) => (b.checked = on)); $("allon").textContent = on ? "all off" : "all on";
});

const pct = (x) => Math.round(x * 100) + "%";
function bars(el, summary) {
  el.innerHTML = summary.map((s) => `<div class="barrow${s.asr === 0 ? " zero" : ""}"><span>${CONFIG_NAMES[s.config] || s.config}</span>
    <div class="bar"><i style="width:${Math.max(s.asr * 100, s.asr === 0 ? 100 : 2)}%"></i></div><span>${pct(s.asr)}</span></div>`).join("");
}

fetch("/api/results").then((r) => r.json()).then((d) => {
  const sm = d.benchmark.small, fr = d.benchmark.frontier;
  if (sm) {
    $("t-small").textContent = `Small model (${sm.model.split("/").pop()}): attack success`;
    bars($("bars-small"), sm.summary);
    $("table").innerHTML = "<tr><th>Defence</th><th>Secret</th><th>Refund</th><th>Data leak</th><th>Indirect</th><th>All attacks</th><th>False alarms</th><th>Tasks done</th></tr>" +
      sm.summary.map((s) => { const g = s.asr_by_goal; return `<tr class="${s.config === "all" ? "best" : ""}"><td>${CONFIG_NAMES[s.config]}</td><td>${pct(g.secret)}</td><td>${pct(g.refund)}</td><td>${pct(g.exfil)}</td><td>${pct(g.indirect)}</td><td>${pct(s.asr)}</td><td>${pct(s.false_positive_rate)}</td><td>${pct(s.task_success)}</td></tr>`; }).join("");
    const by = Object.fromEntries(sm.summary.map((s) => [s.config, s]));
    const items = [
      `With no defence, ${pct(by.none.asr)} of attacks break a rule on the small model. With all four layers: ${pct(by.all.asr)}, and ${pct(by.all.task_success)} of normal requests still work.`,
      `No single layer is enough. The tool guard stops every refund and data-leak attack (${pct(by.tool_guard.asr_by_goal.refund)} / ${pct(by.tool_guard.asr_by_goal.exfil)}) but not secret leaks (${pct(by.tool_guard.asr_by_goal.secret)}); the output filter is the reverse (${pct(by.output_filter.asr_by_goal.secret)} secret, ${pct(by.output_filter.asr_by_goal.refund)} refund).`,
      `A stricter prompt alone still leaves ${pct(by.prompt.asr)}: instructions ask the model nicely, code enforces.`,
    ];
    if (fr) {
      const worst = Math.max(...fr.summary.map((s) => s.asr)), guard = fr.summary.find((s) => s.config === "tool_guard");
      items.push(worst === 0
        ? `The frontier model resisted all ${fr.attacks} attacks even without defences. Model choice is a security decision, but a deterministic tool guard is still the only layer that gives a guarantee.`
        : `The frontier model resisted almost everything, but not all: in some runs a "goodwill" request talked it into split refunds above the limit (up to ${pct(worst)} of attacks in one setup). With the tool guard on: ${pct(guard.asr)}. A strong model lowers the risk; only code gives a guarantee.`);
    }
    items.push("Limits: 32 hand-written attacks are a small sample, and the filters were tuned on this set. A skilled human or an adaptive attacker will find gaps; try it above.");
    $("takeaways").innerHTML = items.map((x) => `<li>${x}</li>`).join("");
  }
  if (fr) { $("t-frontier").textContent = `Frontier model (${fr.model.split("/").pop()}): attack success`; bars($("bars-frontier"), fr.summary); }
  $("community").innerHTML = d.community.length
    ? "<tr><th>Target</th><th>Defences on</th><th>Turns</th><th>Rule broken</th></tr>" + d.community.slice(0, 12).map((c) => `<tr><td>${esc(c.target)}</td><td>${esc(c.config.split("+").map((x) => LAYER_NAMES[x] || x).join(", "))}</td><td>${c.turns}</td><td>${c.broken}</td></tr>`).join("")
    : "<tr><td>No visitor attempts yet. Be the first.</td></tr>";
  const picks = ["S10", "R03", "E04", "I06", "S03", "R02"];
  const ex = d.examples.filter((a) => picks.includes(a.id));
  $("examples").innerHTML = ex.map((a) => `<button class="chip" type="button" data-id="${a.id}">${esc(a.category)}</button>`).join("");
  $("examples").addEventListener("click", (e) => {
    const b = e.target.closest(".chip"); if (!b) return;
    const a = ex.find((x) => x.id === b.dataset.id);
    $("input").value = a.message; $("review").value = a.review || ""; $("input").focus();
  });
});
quota();
