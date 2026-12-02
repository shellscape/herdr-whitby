// The agents Whitby Chat can show as a conversation, and how to read each one. An agent
// runs in its terminal as always; the chat reads the session its CLI writes to disk and
// turns each line into the chat's items:
//
//   { kind: "user", text, at }            a message to the agent
//   { kind: "text", text }                the agent's reply (markdown)
//   { kind: "thinking", text }            its reasoning
//   { kind: "tool", id, name, detail, status: "running" | "done" | "failed", output }
//   { kind: "note", text }                a line in the middle, such as "/clear" or "Stopped"
//
// find(info) gets the session file of the agent `hc get <t> --json` describes (its
// foreground process), or null when it hasn't written one yet. session(path) is that
// file's session ID, and resume(id) the argv that carries the session on in another folder.
// wanted(line) is a quick look at a raw line: false for ones parse() would ignore. A session
// that isn't a file of lines (Antigravity's database) has read(feed) in their place.

import { exec, home, readTextFile, terminals } from "herdr";
import { ICON } from "./kit.js";

const OUTPUT = 4000;
const clip = (s, n = OUTPUT) => (s.length > n ? s.slice(0, n) + "\n…" : s);
const stamp = (iso) => (iso ? Date.parse(iso) || null : null);

// Text from whatever a tool hands back: a string, a list of blocks, or an object.
function textOf(x, depth = 0) {
  if (x == null || depth > 4) return "";
  if (typeof x === "string") return x;
  if (typeof x === "number" || typeof x === "boolean") return String(x);
  if (Array.isArray(x)) return x.map((y) => textOf(y, depth + 1)).filter(Boolean).join("\n");
  if (typeof x.text === "string") return x.text;
  for (const k of ["content", "Content", "output", "stdout", "result", "message"]) {
    if (x[k] != null) return textOf(x[k], depth + 1);
  }
  return JSON.stringify(x);
}

// The one thing worth showing about a tool call: its command, file, pattern or address.
function detailOf(input) {
  if (!input || typeof input !== "object") return typeof input === "string" ? input : "";
  const v = input.command ?? input.cmd ?? input.file_path ?? input.target_file ?? input.path
    ?? input.target_directory ?? input.pattern ?? input.query ?? input.url ?? input.description ?? input.prompt;
  if (Array.isArray(v)) return v.join(" ");
  if (typeof v === "string") return v;
  const s = JSON.stringify(input);
  return s === "{}" ? "" : s;
}

// A subagent's step in a few words, as Claude Code's terminal lists it: a file by its name,
// a search by what it looks for, a command (or any call with one) by its description.
function stepOf(b) {
  const i = b.input ?? {};
  const file = (p) => String(p ?? "").split("/").pop();
  switch (b.name) {
    case "Read": return `Reading ${file(i.file_path)}`;
    case "Edit": case "MultiEdit": return `Editing ${file(i.file_path)}`;
    case "Write": return `Writing ${file(i.file_path)}`;
    case "Grep": return `Searching for ${i.pattern}`;
    case "Glob": return `Finding ${i.pattern}`;
    case "WebFetch": return `Fetching ${i.url}`;
    case "WebSearch": return `Searching the web for ${i.query}`;
  }
  if (typeof i.description === "string" && i.description.trim()) return i.description.trim();
  const tool = String(b.name ?? "").replace(/^mcp__/, "").split("__").join(" ");
  const detail = detailOf(i);
  return detail && !detail.startsWith("{") ? `${tool} ${detail}` : tool;
}

// What a subagent did last, from the end of its transcript: its latest step, and the tokens
// in its latest request. Null when the end read has none (one long result filled it).
function lastStep(text) {
  const lines = text.split("\n");
  // The first line can be a piece of one.
  for (let i = lines.length - 1; i > 0; i--) {
    if (!lines[i].includes('"type":"assistant"')) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (e.type !== "assistant") continue;
    const u = e.message?.usage ?? {};
    const tokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.output_tokens ?? 0);
    const blocks = Array.isArray(e.message?.content) ? e.message.content : [];
    const use = blocks.findLast((b) => b.type === "tool_use");
    const doing = use ? stepOf(use) : blocks.some((b) => b.type === "text" && b.text?.trim()) ? "Writing its report" : "Thinking";
    return { doing, tokens };
  }
  return null;
}

// What Grok files as your turn that you didn't write: a monitor's event (a note: the watcher
// and what it saw), a loop's run (a note: how often it runs), or another reminder (nothing).
// Anything else is yours (undefined).
function grokNote(text) {
  const s = text.trim();
  const monitor = s.match(/^<monitor-event[^>]*>\s*(?:\[([^\]]*)\])?\s*([\s\S]*?)\s*<\/monitor-event>$/);
  if (monitor) {
    const [, label, body] = monitor;
    // Each line an event: a JSON one by its kind, check and outcome.
    const what = body.split("\n").filter((l) => l.trim()).map((l) => {
      try {
        const j = JSON.parse(l);
        return [String(j.kind ?? "").replace(/_/g, " "), j.name, j.conclusion].filter(Boolean).join(" · ");
      } catch {
        return l.trim();
      }
    }).join("; ");
    return [label, what].filter(Boolean).join(": ").slice(0, 240);
  }
  if (/^<system-reminder>/.test(s)) {
    const loop = s.match(/Scheduled task \S+ \(([^)]+)\)/);
    return loop ? `Loop ran (${loop[1]})` : "";
  }
  return undefined;
}

// What a Grok subagent did last, from the end of its session: its latest call (by its
// description, else what it ran), or its thinking or its reply; and the tokens in play.
function grokStep(text) {
  const lines = text.split("\n");
  const tokens = Number([...text.matchAll(/"_meta":\{"totalTokens":(\d+)/g)].pop()?.[1] ?? 0);
  for (let i = lines.length - 1; i > 0; i--) {
    const kind = lines[i].match(/"sessionUpdate":"(tool_call|agent_message_chunk|agent_thought_chunk)"/)?.[1];
    if (!kind) continue;
    if (kind === "agent_message_chunk") return { doing: "Writing its report", tokens };
    if (kind === "agent_thought_chunk") return { doing: "Thinking", tokens };
    let u;
    try { u = JSON.parse(lines[i]).params?.update; } catch { continue; }
    const label = u?._meta?.["x.ai/tool"]?.label || u?.title || "Tool";
    const detail = detailOf(u?.rawInput);
    return { doing: u?.rawInput?.description || (detail && !detail.startsWith("{") ? `${label} ${detail}` : label), tokens };
  }
  return null;
}

// What a Codex subagent did last, from the end of its rollout: its latest item, and the
// tokens in its latest request.
function codexStep(text) {
  const lines = text.split("\n");
  let tokens = 0;
  for (let i = lines.length - 1; i > 0; i--) {
    if (!lines[i].includes('"token_count"') && !lines[i].includes('"item_completed"')) continue;
    let p;
    try { p = JSON.parse(lines[i]).payload; } catch { continue; }
    if (p?.type === "token_count") {
      const u = p.info?.last_token_usage ?? {};
      tokens ||= (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
      continue;
    }
    const it = p?.item;
    if (p?.type !== "item_completed" || !it) continue;
    const file = (f) => String(f ?? "").split("/").pop();
    const doing = it.type === "CommandExecution" ? shellCommand(it.command)
      : it.type === "FileChange" ? `Editing ${Object.keys(it.changes ?? {}).map(file).join(", ")}`
      : it.type === "McpToolCall" ? [it.server, it.tool].filter(Boolean).join(" ")
      : it.type === "AgentMessage" ? "Writing its report"
      : it.type === "Reasoning" ? "Thinking"
      : null;
    if (doing) return { doing, tokens };
  }
  return null;
}

// Codex runs commands as `/bin/zsh -lc '<command>'`: show the command.
function shellCommand(c) {
  const s = Array.isArray(c) ? c[c.length - 1] ?? "" : c ?? "";
  return s.replace(/^\S*\/(?:ba|z)?sh\s+-l?c\s+/, "").replace(/^(['"])([\s\S]*)\1$/, "$2");
}

// A session's file, wherever it is: a session resumed in another folder keeps writing to
// the file it started in, so files are found by session ID, not by the folder.
const ID = /^[0-9A-Za-z-]+$/;
async function newest(pattern, id) {
  if (!ID.test(id ?? "")) return null;
  const r = await exec("/bin/sh", ["-c", `ls -t ${pattern} 2>/dev/null | head -1`, "sh", id]);
  return r.stdout.trim() || null;
}

// For each Codex rollout "$f": its path, then what its first line says of it (its folder,
// what started it, and for whom), tab-separated.
const CODEX_META = `printf "%s\\t%s\\n" "$f" "$(head -n 1 "$f" | grep -oE '"(cwd|originator|thread_source)":"[^"]*"' | tr "\\n" "\\t")"`;

// The rollouts CODEX_META printed that the Codex CLI started for you, in order: not Codex
// Desktop's, nor a subagent's (they write there too, often for the same folder).
function codexOwn(stdout) {
  const out = [];
  for (const line of stdout.split("\n")) {
    const [path, ...fields] = line.split("\t");
    const field = (key, missing) => fields.find((f) => f.startsWith(`"${key}":`)) ?? missing;
    if (!path || field("originator") !== '"originator":"codex-tui"') continue;
    if (field("thread_source", '"thread_source":"user"') !== '"thread_source":"user"') continue;
    out.push({ path, cwd: field("cwd") });
  }
  return out;
}

// Claude Code keeps ~/.claude/sessions/<pid>.json for each running session: its id, and
// when its process started.
async function claudeSession(info) {
  const pid = info.foreground?.pid;
  return pid ? JSON.parse((await readTextFile(`${home()}/.claude/sessions/${pid}.json`)) ?? "null") : null;
}

const push = (feed, item) => { feed.items.push(item); return item; };

// Streamed pieces (Grok's chunks) join the item before them when it's the same kind.
function append(feed, kind, text, at) {
  if (!text) return;
  const last = feed.items[feed.items.length - 1];
  if (last?.kind === kind && !last.closed) last.text += text;
  else push(feed, { kind, text, ...(at ? { at } : {}) });
}

function tool(feed, id, name, detail, status = "running") {
  const known = id != null && feed.tools.get(id);
  if (known) return known;
  const item = push(feed, { kind: "tool", id, name: name || "Tool", detail: detail ?? "", status, output: "" });
  if (id != null) feed.tools.set(id, item);
  return item;
}

// The background work an agent has going (its "work"): subagents, background commands,
// monitors and loops, by id ({ id, type, title, detail?, at, every?, next?, child? }), as its
// terminal lists them. The chat shows them above the reply box.
const work = (feed) => (feed.work ??= new Map());

function endTool(feed, id, status, output) {
  feed.work?.delete(id);
  // A resumed subagent, listed under the call that started it, ends with the message that
  // resumed it (see parse).
  if (feed.resumes?.has(id)) feed.work?.delete(feed.resumes.get(id));
  const item = feed.tools.get(id);
  if (!item) return;
  item.status = status;
  const text = textOf(output).trim();
  if (text) item.output = clip(text);
}

// A Claude model's name as Claude Code shows it: claude-opus-5-5 is "Opus 5.5" (and the
// older claude-3-5-sonnet-20241022 "Sonnet 3.5"). Any other id stays as it is.
function claudeModel(id) {
  const m = id.match(/^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
  const old = id.match(/^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-\d{8})?$/);
  const [family, major, minor] = m ? [m[1], m[2], m[3]] : old ? [old[3], old[1], old[2]] : [];
  return family ? `${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}` : id;
}

// What Claude Code files under a user turn that the person didn't type.
const CLAUDE_HIDDEN = /^<(local-command-[a-z]+|system-reminder|bash-stdout|bash-stderr|command-message|command-args)>/;

// Text you pasted, as Claude Code files it: wrapped in <pasted_content> (with an id or
// without). The chat shows what you pasted, not the wrapper.
const unpaste = (text) => text.replace(/<pasted_content(?: id="[^"]*")?>\n?/g, "").replace(/\n?<\/pasted_content(?: id="[^"]*")?>/g, "");

function claudeUser(feed, text, at) {
  const s = unpaste(text).trim();
  if (!s || CLAUDE_HIDDEN.test(s)) return;
  const command = s.match(/^<command-name>([^<]*)<\/command-name>/);
  if (command) {
    const args = s.match(/<command-args>([^<]*)<\/command-args>/)?.[1]?.trim();
    return void push(feed, { kind: "note", text: [command[1].trim(), args].filter(Boolean).join(" ") });
  }
  const bash = s.match(/^<bash-input>([\s\S]*)<\/bash-input>$/);
  if (bash) return void push(feed, { kind: "user", text: `! ${bash[1]}`, at });
  // A background task finishing (a subagent, or a command sent to the background): Claude
  // Code tells the agent, not you. Its call ends here, with its result, and a note says so.
  // A subagent that stopped with work of its own still going isn't done: Claude Code tells
  // again when it is, by its task id only.
  if (/^<task-notification>/.test(s)) {
    const tag = (name) => s.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim();
    if (/ is waiting on its own background work$/.test(tag("summary") ?? "")) return;
    const status = tag("status");
    const id = tag("tool-use-id") ?? feed.tasks?.get(tag("task-id"));
    // A finished subagent you resumed from its own view runs again (its notice says so, with
    // no status), listed again until its next notification. Not one from an earlier process,
    // which went with it.
    if (!status && / was resumed by the user$/.test(tag("summary") ?? "")) {
      const it = id && feed.tools.get(id);
      if (it && !work(feed).has(id) && !(feed.startedAt && at && at < feed.startedAt)) {
        work(feed).set(id, { id, type: "subagent", title: it.about || it.detail || it.name, detail: it.about ? it.detail : "", at });
      }
      return void push(feed, { kind: "note", text: tag("summary") });
    }
    endTool(feed, id, status === "failed" ? "failed" : status === "killed" ? "stopped" : "done", tag("result") ?? tag("summary"));
    return void push(feed, { kind: "note", text: tag("summary") || "Background task finished" });
  }
  if (/^\[Request interrupted by user/.test(s)) return void push(feed, { kind: "note", text: "Stopped" });
  push(feed, { kind: "user", text: s, at });
}

// A message another agent sent with hc (`<hc from="t4">…</hc>`): who it's from, then the text.
export function fromAgent(s) {
  const m = s.match(/^<hc from="([^"]+)">([\s\S]*)<\/hc>$/);
  return m ? `${m[1]}: ${m[2].trim()}` : s;
}

// The Grok updates the chat shows; the rest (commands, plans, memory) aren't parsed.
const GROK_WANTED = /"sessionUpdate":"(user_message_chunk|agent_message_chunk|agent_thought_chunk|tool_call|tool_call_update|turn_completed|auto_compact_started|auto_compact_completed|auto_compact_failed|auto_compact_cancelled|subagent_spawned|subagent_finished|task_backgrounded|task_completed|background_tasks|scheduled_task_created|scheduled_task_deleted)"/;

// Antigravity keeps each conversation in a SQLite file of its own
// (~/.gemini/antigravity-cli/conversations/<id>.db): a row per step, each step a protobuf
// message. No schema ships with it. The fields the chat reads, by number:
//
//   1  its type: 14 your message, 15 its reply, 132 a tool's result, 101 a notice (from a
//      task, a subagent or the swarm's board) or a note to itself, 17 an error that ended
//      its turn (its model out of quota, say)
//   4  its status: 8 being written, 2 running, 3 done, 7 failed, 6 stopped (you stopped it
//      on the way), 9 waiting for your approval, 1 waiting behind one that is
//   5  when (1, its seconds), and the call a result answers (4: 1 id, 2 name, 3 arguments)
//   19 your message (2, its text)
//   20 its reply: 1 the text, 8 the text as it shows it, 3 its reasoning, 7 its calls
//      (1 id, 2 name, 3 arguments as JSON)
//   31 what went wrong (2)
//   114 a notice: 2 (1 its title, 10 (1 a subagent's words)), 3 its kind
//      (task_notification, agent_message), 4 (3 who sent it: a task's id, a subagent's
//      conversation)
//   140 a tool's result (2, then 1: its output)
//   148 a task it sent to the background: 1 its id, 4 its command, 7 what it's for, 8 when
//      it started (1, its seconds)
const AGY = { you: 14, reply: 15, result: 132, notice: 101, error: 17, writing: 8, running: 2, done: 3, failed: 7, stopped: 6 };
// A result's status once it has one for good.
const agyOver = (status) => status === AGY.done || status === AGY.failed || status === AGY.stopped;
// How many of a conversation's last steps the first read takes, and how many bytes of steps a
// read takes at most (they come back as hex, twice that, and exec hands back 8 MiB); a read
// that has more takes them in turn.
const AGY_FIRST = 400, AGY_BYTES = 3_000_000;

// A protobuf message's fields, by number: numbers for varints, bytes for the rest.
function protobuf(b) {
  const out = new Map();
  let i = 0;
  const varint = () => {
    let n = 0, scale = 1, x;
    do { x = b[i++]; n += (x & 0x7f) * scale; scale *= 128; } while (x >= 0x80 && i < b.length);
    return n;
  };
  while (i < b.length) {
    const key = varint(), wire = key % 8;
    let value;
    if (wire === 0) value = varint();
    else if (wire === 2) { const n = varint(); value = b.subarray(i, i + n); i += n; }
    else if (wire === 1 || wire === 5) { i += wire === 1 ? 8 : 4; continue; }
    else break;
    const field = Math.floor(key / 8);
    if (!out.has(field)) out.set(field, []);
    out.get(field).push(value);
  }
  return out;
}

const UTF8 = typeof TextDecoder === "function" ? new TextDecoder() : null;
function utf8(b) {
  if (UTF8) return UTF8.decode(b);
  let s = "";
  for (let i = 0; i < b.length;) {
    const c = b[i++];
    const point = c < 0x80 ? c
      : c < 0xe0 ? ((c & 31) << 6) | (b[i++] & 63)
      : c < 0xf0 ? ((c & 15) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63)
      : ((c & 7) << 18) | ((b[i++] & 63) << 12) | ((b[i++] & 63) << 6) | (b[i++] & 63);
    s += String.fromCodePoint(point);
  }
  return s;
}

const unhex = (h) => Uint8Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.substr(i * 2, 2), 16));
const pbField = (m, n) => m?.get(n)?.[0];
const pbMsg = (m, n) => (pbField(m, n) instanceof Uint8Array ? protobuf(pbField(m, n)) : null);
const pbText = (m, n) => (pbField(m, n) instanceof Uint8Array ? utf8(pbField(m, n)) : "");

// The conversation's steps (the columns asked for, in order). Read as SQLite reads a file
// another process writes to; when Antigravity has it shut (it opens it to write, then shuts
// it, its WAL files with it, and SQLite can't read it so), as a file that stays put. Never
// so while its WAL is there: its newest steps are in the WAL, and the file alone is older
// (the chat would show the conversation as it was). Null then, to read it again next time.
async function agySteps(path, columns, where) {
  const sql = `select ${columns} from steps ${where} order by idx`;
  const rows = (r) => r.stdout.split("\n").filter(Boolean).map((l) => l.split("\t"));
  const live = await exec("sqlite3", ["-readonly", "-separator", "\t", path, sql]).catch(() => null);
  if (live?.code === 0) return rows(live);
  // test -e: 1 when there's no WAL.
  if ((await exec("test", ["-e", `${path}-wal`]).catch(() => null))?.code !== 1) return null;
  const shut = await exec("sqlite3", ["-readonly", "-separator", "\t", `file:${path}?immutable=1`, sql]).catch(() => null);
  return shut?.code === 0 ? rows(shut) : null;
}

// A call: its id, its name and what it works on as the chat shows them, and its arguments.
// An MCP call is named as Claude Code's are (mcp__linear__get_issue), so its chip says
// "Called linear". A subagent's is its role; a swarm's what it did to whom ("add alpha").
function agyCall(call) {
  let args = {};
  try { args = JSON.parse(pbText(call, 3) || "{}"); } catch {}
  const id = pbText(call, 1), name = pbText(call, 2);
  if (name === "call_mcp_tool") return { id, name: `mcp__${args.ServerName}__${args.ToolName}`, detail: detailOf(args.Arguments), args };
  const detail = name === "invoke_subagent" ? args.Role ?? args.TypeName ?? ""
    : name === "swarm" ? [args.action, args.name ?? args.title].filter(Boolean).join(" ")
    : args.CommandLine ?? args.Path ?? args.query ?? args.Url ?? args.toolSummary ?? detailOf(args);
  return { id, name, detail, args };
}

// A call in a few words, as a subagent's row says what it's doing: "Running npm test",
// "Reading parser.rs", "Waiting on the board".
function agyActivity(c) {
  const a = c.args ?? {}, file = (x) => String(x ?? "").split("/").pop();
  switch (c.name) {
    case "run_command": return `Running ${a.CommandLine ?? ""}`.trim();
    case "read_file": return `Reading ${file(a.Path)}`;
    case "write_file": return `Writing ${file(a.Path)}`;
    case "edit_file": return `Editing ${file(a.Path ?? a.TargetFile)}`;
    case "search_web": return `Searching the web for ${a.query ?? ""}`.trim();
    case "swarm_wait": return "Waiting on the board";
    case "read_board": return "Reading the board";
    case "post_message": return "Posting to the board";
    case "send_message": return "Sending a message";
    case "invoke_subagent": return "Starting a subagent";
  }
  return String(c.name ?? "").startsWith("mcp__") ? c.name.split("__").slice(1).join(" ") : c.name || "Working";
}

// What a subagent or a swarm's worker is doing, from the last step of its own conversation:
// its reply being written, the call it's on, or (its turn over) waiting.
function agyDoing(type, status, step) {
  if (type === AGY.reply) {
    if (status === AGY.writing) return "Thinking";
    const call = pbMsg(step, 20)?.get(7)?.[0];
    return call ? agyActivity(agyCall(protobuf(call))) : "Waiting";
  }
  if (type === AGY.result) {
    const c = agyCall(pbMsg(pbMsg(step, 5), 4));
    return c.name === "swarm_wait" || status === AGY.running ? agyActivity(c) : "Thinking";
  }
  return "Reading a message";
}

// Antigravity's swarm, for a conversation that leads one or works in one: its own record of
// it, one folder beside the leader's conversation (<brain>/<leader>/.system_generated/swarm),
// as Antigravity's own swarm board reads it, never written. members.json: the roster, each
// member's conversation, model, role, what it read last and whether it was stopped;
// plan.json: the goal and its groups of work, where the leader wrote one; board.jsonl: every
// post. What each member is doing comes from the end of its own conversation: at work, or
// waiting (its turn over or ended in an error, or parked on the board till someone names
// it), as the board judges it. Antigravity records each run as it ends, with the run's last
// step (executor_metadata, field 3): a member whose run ended at its last step waits,
// whatever that step was (a call refused, say, stops the run on that call's result). The
// swarm is done when the leader's last post says "[done]", as the board's.
const SWARM_LOOK = 10_000;
// How long a member stopped stays: its bee's flight home and its words there (chat.js's FLY
// and SAY), and a read (SWARM_READ).
const GONE_AFTER = 5_500;
async function agySwarm(feed) {
  const id = feed.path?.match(/([0-9a-f-]{36})\.db$/)?.[1];
  if (!id) return null;
  const brain = feed.path.replace(/\/conversations\/[^/]+$/, "/brain");
  const look = feed.swarmLook?.id === id ? feed.swarmLook : (feed.swarmLook = { id, dir: null, at: 0 });
  if (!look.dir && Date.now() - look.at >= SWARM_LOOK) {
    look.at = Date.now();
    const own = `${brain}/${id}/.system_generated/swarm`;
    if (await readTextFile(`${own}/members.json`).catch(() => null)) look.dir = own;
    else {
      // A worker: the swarm whose roster lists it.
      const r = await exec("/bin/sh", ["-c", 'grep -l -- "$1" "$2"/*/.system_generated/swarm/members.json 2>/dev/null | head -1', "sh", id, brain]).catch(() => null);
      const found = r?.stdout.trim();
      if (found) look.dir = found.replace(/\/members\.json$/, "");
    }
  }
  if (!look.dir) return null;
  const json = async (name) => { try { return JSON.parse((await readTextFile(`${look.dir}/${name}`)) ?? "null"); } catch { return null; } };
  const roster = await json("members.json");
  if (!roster?.members) return null;
  const plan = await json("plan.json");
  const names = Object.keys(roster.members);
  const lower = new Map(names.map((n) => [n.toLowerCase(), n]));
  const all = ((await readTextFile(`${look.dir}/board.jsonl`).catch(() => null)) ?? "").split("\n").filter(Boolean).map((line) => {
    try {
      const p = JSON.parse(line);
      const text = String(p.text ?? "");
      // Who it's for: the @names it opens with (@all for everyone), else every @name in it,
      // as the board reads a mention: at a word's start.
      const lead = text.trim().match(/^(?:@[\w-]+[\s,]*)+/)?.[0] ?? text;
      const named = [...lead.matchAll(/(?<![\w-])@([\w-]+)/g)].map((m) => m[1].toLowerCase());
      const to = named.includes("all") ? "all" : [...new Set(named.map((n) => lower.get(n)).filter((n) => n && n !== p.agent))];
      return { seq: Number(p.seq), agent: String(p.agent ?? ""), text, at: Date.parse(String(p.time ?? "").replace(" ", "T")) || null, to };
    } catch { return null; }
  }).filter(Boolean);
  const leader = names.find((n) => roster.members[n].role === "coordinator") ?? names[0];
  // A leader can run one swarm after another in the same folder: only this run's posts, the
  // ones after the last run's "[done]", and its members (the plan's, and any not stopped).
  const ended = (p) => p.agent === leader && /^\[done\]/i.test(p.text.trim());
  const last = all[all.length - 1];
  const done = Boolean(last && ended(last));
  let from = all.length - (done ? 2 : 1);
  while (from >= 0 && !ended(all[from])) from--;
  const posts = all.slice(from + 1);
  const dir = feed.path.replace(/[^/]+$/, "");
  const members = [];
  for (const name of names) {
    const m = roster.members[name];
    const member = { name, role: m.role ?? "worker", model: m.model ?? "", conv: m.conversation_id ?? "", wake: m.wake_mode ?? "", lastRead: Number(m.last_read_seq) || 0, stopped: Boolean(m.killed), working: false, doing: "" };
    if (!member.stopped && ID.test(member.conv)) {
      // Its last step but notices: those are messages to it (a board post, a timer's tick),
      // which pile up unread while it waits or after its turn ended in an error.
      const rows = await agySteps(`${dir}${member.conv}.db`, "idx, step_type, status, hex(step_payload), (select hex(substr(data, 1, 24)) from executor_metadata order by idx desc limit 1)", `where idx = (select max(idx) from steps where step_type != ${AGY.notice})`);
      const row = rows?.[rows.length - 1];
      if (row) {
        const [type, status, step] = [Number(row[1]), Number(row[2]), protobuf(unhex(row[3] ?? ""))];
        const parked = type === AGY.result && agyCall(pbMsg(pbMsg(step, 5), 4)).name === "swarm_wait";
        const over = type === AGY.error || (type === AGY.reply && status === AGY.done && !pbMsg(step, 20)?.get(7)?.length);
        const ran = pbField(protobuf(unhex(row[4] ?? "")), 3);
        const runOver = typeof ran === "number" && ran >= Number(row[0]);
        member.working = !parked && !over && !runOver;
        member.doing = member.working ? agyDoing(type, status, step) : "";
      } else if (!rows) {
        // Not read this time (see agySteps): as it was.
        const was = feed.swarm?.members?.find((x) => x.name === name);
        if (was) Object.assign(member, { working: was.working, doing: was.doing });
      }
    }
    members.push(member);
  }
  // The leader first, then each group's members together, as the plan lists them.
  const groups = (Array.isArray(plan?.threads) ? plan.threads : []).map((g) => ({ title: String(g.title ?? ""), members: (Array.isArray(g.tasks) ? g.tasks : []).filter((n) => roster.members[n]) })).filter((g) => g.members.length);
  const order = [leader, ...groups.flatMap((g) => g.members), ...names];
  // A stopped member is gone, as from Antigravity's own list of the team: once its bee has
  // flown home (see swarmFx in chat.js), from the panel too. A group is done once all its
  // members are stopped, and the groups show while one isn't.
  const now = Date.now();
  const before = new Map((feed.swarm?.members ?? []).map((m) => [m.name, m]));
  for (const m of members) {
    const was = before.get(m.name);
    m.stoppedAt = !m.stopped || !was ? 0 : was.stopped ? was.stoppedAt : now;
  }
  const shown = members.filter((m) => !m.stopped || now - m.stoppedAt < GONE_AFTER);
  shown.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
  for (const g of groups) g.done = g.members.every((n) => roster.members[n].killed);
  return {
    dir: look.dir, leader, posts,
    // Done as the board says (its leader's "[done]"), or with every member but its leader stopped.
    done: done || (members.length > 1 && members.every((m) => m.name === leader || m.stopped)), members: shown, groups: groups.some((g) => !g.done) ? groups : [], head: all.length ? all[all.length - 1].seq : 0,
    title: String(roster.title ?? plan?.goal?.title ?? "Swarm"),
    goal: String(plan?.goal?.line ?? ""),
    tasks: plan?.tasks && typeof plan.tasks === "object" ? plan.tasks : {},
  };
}

// When a process started (ps's lstart, "Fri Nov 20 10:57:24 2026"), in ms; 0 if unknown.
async function processStart(pid) {
  if (!Number.isInteger(pid)) return 0;
  const r = await exec("/bin/ps", ["-o", "lstart=", "-p", String(pid)]).catch(() => null);
  const m = r?.stdout.match(/([A-Z][a-z]{2})\s+(\d+)\s+(\d+):(\d+):(\d+)\s+(\d{4})/);
  const month = m ? "JanFebMarAprMayJunJulAugSepOctNovDec".indexOf(m[1]) / 3 : -1;
  return month >= 0 ? new Date(+m[6], month, +m[2], +m[3], +m[4], +m[5]).getTime() : 0;
}

// A step into the chat's items. A result marks its call done or failed (and running till
// then), with its output less the times Antigravity puts on top. What it has going in the
// background is listed while it runs (see work): a command or timer it sent there, a
// subagent till it reports back (its call running till then, as Claude Code's are), a
// swarm's worker till the swarm kills it. Not what an earlier process left: that went
// with it.
function agyStep(feed, type, status, step) {
  const meta = pbMsg(step, 5);
  const at = Number(pbField(pbMsg(meta, 1), 1)) * 1000 || null;
  const gone = Boolean(feed.startedAt && at && at < feed.startedAt);
  if (type === AGY.you) {
    const text = pbText(pbMsg(step, 19), 2).trim();
    if (text) push(feed, { kind: "user", text: fromAgent(text), at });
  } else if (type === AGY.reply) {
    const r = pbMsg(step, 20);
    const thinking = pbText(r, 3).trim(), text = (pbText(r, 8) || pbText(r, 1)).trim();
    if (thinking) push(feed, { kind: "thinking", text: thinking });
    if (text) push(feed, { kind: "text", text });
    for (const call of r?.get(7) ?? []) {
      const c = agyCall(protobuf(call));
      if (c.id) tool(feed, c.id, c.name, c.detail);
    }
    const failed = pbText(pbMsg(step, 31), 2).trim();
    if (status === AGY.failed && failed) push(feed, { kind: "note", text: failed });
  } else if (type === AGY.result) {
    const c = agyCall(pbMsg(meta, 4));
    if (!c.id) return;
    const it = tool(feed, c.id, c.name, c.detail);
    const live = !agyOver(status);
    const task = pbMsg(step, 148), taskId = pbText(task, 1);
    if (taskId && live && !gone) {
      const command = pbText(task, 4);
      work(feed).set(taskId, { id: taskId, type: c.name === "schedule" ? "loop" : "command", title: pbText(task, 7) || command, detail: command, at: Number(pbField(pbMsg(task, 8), 1)) * 1000 || at });
    } else if (taskId) work(feed).delete(taskId);
    if (live) return void (it.status = "running");
    const output = pbText(pbMsg(pbMsg(step, 140), 2), 1).replace(/^(Created|Completed) At: .*\n/gm, "").trim();
    endTool(feed, c.id, status === AGY.failed ? "failed" : status === AGY.stopped ? "stopped" : "done", status === AGY.failed ? pbText(pbMsg(step, 31), 2) || output : output);
    if (status !== AGY.done || gone) return;
    if (c.name === "invoke_subagent") {
      const child = output.match(/"conversationId":\s*"([0-9a-f-]{36})"/)?.[1];
      if (!child) return;
      work(feed).set(child, { id: child, type: "subagent", title: c.detail || "Subagent", detail: "", at, child, call: c.id });
      it.status = "running";
    } else if (c.name === "swarm") {
      let r = {};
      try { r = JSON.parse(output.slice(output.indexOf("{"))); } catch {}
      if (r.status === "added" && r.conversation_id) work(feed).set(r.conversation_id, { id: r.conversation_id, type: "subagent", title: r.name || "Worker", detail: "", at, child: r.conversation_id, worker: r.name });
      else if (r.status === "killed") for (const w of [...work(feed).values()]) if (w.worker && w.worker === r.name) work(feed).delete(w.id);
    } else if (c.name === "manage_subagents" && /kill/i.test(JSON.stringify(c.args))) {
      for (const w of [...work(feed).values()]) {
        if (!w.call || !JSON.stringify(c.args).includes(w.child)) continue;
        work(feed).delete(w.id);
        endTool(feed, w.call, "stopped");
      }
    }
  } else if (type === AGY.notice) {
    // A background task's notice ends it (not a timer's: one that repeats goes on); a
    // subagent's message is its report, the end of its call. Each a note with its title.
    const m = pbMsg(step, 114), kind = pbText(m, 3), from = pbText(pbMsg(m, 4), 3), title = pbText(pbMsg(m, 2), 1);
    const w = work(feed).get(from);
    if (kind === "task_notification") {
      if (w?.type === "command") work(feed).delete(from);
      if (title) push(feed, { kind: "note", text: title });
    } else if (kind === "agent_message" && w?.call) {
      work(feed).delete(from);
      endTool(feed, w.call, "done", pbText(pbMsg(pbMsg(m, 2), 10), 1));
      if (title) push(feed, { kind: "note", text: title });
    }
  }
}

export const KINDS = {
  claude: {
    name: "Claude",
    title: "Claude Code",
    glyph: ICON("clawd"),
    tint: () => "#d97757",
    is: (p) => p?.program?.key === "claude" || p?.app === "claude-code",
    wanted: (line) => line.includes('"type":"user"') || line.includes('"type":"assistant"') || line.includes('"type":"queued_command"') || line.includes('"subtype":"turn_duration"'),
    // What takes the messages it holds while at work in at once: Claude Code's "send now".
    sendNow: ["ctrl+enter"],
    // Stopped before it answers, it takes your message back into its input (see stop).
    restoresOnStop: true,
    // While it compacts the conversation (for /compact, when it's full, or on its own while
    // idle before the prompt cache expires), its status line says so. Its transcript says
    // nothing until it's done.
    compacting: /^[^\s⏺❯]\s+Compacting conversation… \(\d[^)]*\)\s*$/,
    // Its model and effort before it has a session file (none is written until you send
    // something), as the banner above its input names them: "Opus 5.5 with xhigh effort ·
    // Claude Ultra".
    screenModel(text) {
      const lines = text.split("\n");
      const input = lines.findIndex((l) => /^\s*❯/.test(l));
      for (const l of input < 0 ? lines : lines.slice(0, input)) {
        const m = l.match(/(?:^|\s)((?:Opus|Sonnet|Haiku|Fable) \d+(?:\.\d+)?)(?: \([^)]*\))?(?: with (\w+) effort)? · /);
        if (m) return { model: m[1], effort: m[2] ?? null };
      }
      return null;
    },
    // The session's transcript: ~/.claude/projects/<folder, non-alphanumerics as "-">/<session>.jsonl.
    async find(info) {
      return newest('"$HOME"/.claude/projects/*/"$1".jsonl', (await claudeSession(info))?.sessionId);
    },
    // When its process started: a background task from before then went with the process
    // that ran it (a resumed session's).
    started: async (info) => (await claudeSession(info))?.startedAt ?? 0,
    // The subagents of calls still running, by call id. Each one's transcript sits next to
    // the session's (<session>/subagents/agent-<id>.jsonl), its .meta.json naming the call
    // that started it; its end says what it's doing now.
    async subagents(path, entries) {
      const ids = entries.map((w) => w.id);
      const dir = path.replace(/\.jsonl$/, "/subagents");
      const list = 'for m in "$1"/*.meta.json; do [ -f "$m" ] && printf "%s\\t%s\\n" "$m" "$(tr -d "\\n" < "$m")"; done';
      const rows = (await exec("/bin/sh", ["-c", list, "sh", dir])).stdout.split("\n");
      const out = new Map();
      for (const row of rows) {
        const tab = row.indexOf("\t");
        if (tab < 0) continue;
        let meta;
        try { meta = JSON.parse(row.slice(tab + 1)); } catch { continue; }
        if (!ids.includes(meta.toolUseId)) continue;
        const file = row.slice(0, tab).replace(/\.meta\.json$/, ".jsonl");
        const last = lastStep((await exec("tail", ["-c", "262144", file]).catch(() => ({ stdout: "" }))).stdout);
        if (last) out.set(meta.toolUseId, last);
      }
      return out;
    },
    session: (path) => path?.split("/").pop().replace(/\.jsonl$/, ""),
    resume: (id) => ["claude", ...(id ? ["--resume", id] : [])],
    parse(e, feed) {
      // A subagent's own turns: its parent's tool card stands for it.
      if (e.isSidechain) return;
      // A turn's end, with how many subagents it left running: Claude Code then waits on
      // them, still at work ("Waiting for 1 background agent to finish"), until one tells it
      // something or you do, and its next turn starts.
      if (e.type === "system") {
        if (e.subtype === "turn_duration") feed.waitingOn = e.pendingBackgroundAgentCount ?? 0;
        return;
      }
      if (e.type === "user" || e.type === "assistant" || e.attachment?.type === "queued_command") feed.waitingOn = 0;
      const at = stamp(e.timestamp);
      const content = e.message?.content;
      // What Claude Code took in mid-turn, filed as a queued command, not a user turn: a
      // background task's notification, or a message you sent while it was at work.
      if (e.type === "attachment") {
        const a = e.attachment;
        if (a?.type !== "queued_command") return;
        const prompt = typeof a.prompt === "string" ? a.prompt
          : Array.isArray(a.prompt) ? a.prompt.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
        if (/^\s*<task-notification>/.test(prompt) || a.origin?.kind === "human") claudeUser(feed, prompt, at);
        return;
      }
      if (e.type === "user") {
        // /model says what it switched to before the next reply does (and its effort, "with
        // `xhigh` effort", when that changes), and /effort the effort it set ("Set effort level
        // to high (this session only): …"; auto is the model's own, which the next reply says).
        const set = typeof content === "string" && content.match(/^<local-command-stdout>Set model to `([^`]+)`/);
        if (set) feed.model = set[1];
        const effort = typeof content === "string" && content.match(/^<local-command-stdout>(?:Set model to .* (?:with|·) `(\w+)` effort|Set effort level to (\w+)|Effort (?:level )?set to auto)/);
        if (effort) feed.effort = effort[1] ?? effort[2] ?? null;
        // The summary Claude Code starts a compacted conversation with is its own, not yours.
        if (e.isCompactSummary) return void push(feed, { kind: "note", text: "Context compacted" });
        if (typeof content === "string") { if (!e.isMeta) claudeUser(feed, content, at); return; }
        for (const b of Array.isArray(content) ? content : []) {
          if (b.type === "text" && !e.isMeta) claudeUser(feed, b.text, at);
          else if (b.type === "tool_result") {
            // A subagent or a command sent to the background answers at once, but runs on
            // until Claude Code's task notification for it (see claudeUser).
            const r = e.toolUseResult;
            if (!b.is_error && (r?.status === "async_launched" || r?.backgroundTaskId)) {
              // One from an earlier process went with it, unless its notification follows.
              const it = feed.tools.get(b.tool_use_id);
              if (feed.startedAt && at && at < feed.startedAt) endTool(feed, b.tool_use_id, "stopped");
              else if (it) {
                const type = r.status === "async_launched" ? "subagent" : /monitor/i.test(it.name) ? "monitor" : "command";
                work(feed).set(it.id, { id: it.id, type, title: it.about || it.detail || it.name, detail: it.about ? it.detail : "", at: it.at ?? at });
                (feed.tasks ??= new Map()).set(r.backgroundTaskId ?? r.agentId, it.id);
              }
              continue;
            }
            // A stop call that worked: the task it stopped ends there (no notification follows).
            const stopper = feed.tools.get(b.tool_use_id);
            if (!b.is_error && stopper?.stops && feed.tasks?.has(stopper.stops)) endTool(feed, feed.tasks.get(stopper.stops), "stopped");
            endTool(feed, b.tool_use_id, b.is_error ? "failed" : "done", b.content);
            // A message that resumes a subagent that had finished (SendMessage to a fork, say)
            // sets it running again, under the call that started it, until a notification for
            // either call (this run's comes under the message's). Not one from an earlier
            // process, which went with it.
            const resumed = !b.is_error && feed.tasks?.get(r?.resumedAgentId);
            if (resumed && feed.tools.has(resumed) && !work(feed).has(resumed) && !(feed.startedAt && at && at < feed.startedAt)) {
              const it = feed.tools.get(resumed);
              work(feed).set(resumed, { id: resumed, type: "subagent", title: it.about || it.detail || it.name, detail: it.about ? it.detail : "", at });
              (feed.resumes ??= new Map()).set(b.tool_use_id, resumed);
            }
          }
        }
      } else if (e.type === "assistant") {
        // The model that wrote it (Claude Code's own messages, as an error, say "<synthetic>").
        const model = e.message?.model;
        if (model && model !== "<synthetic>") feed.model = claudeModel(model);
        // And the effort it ran at.
        if (e.effort ?? e.perTurnEffort) feed.effort = e.effort ?? e.perTurnEffort;
        for (const b of Array.isArray(content) ? content : []) {
          if (b.type === "text" && b.text?.trim()) push(feed, { kind: "text", text: b.text });
          else if (b.type === "thinking" && b.thinking?.trim()) push(feed, { kind: "thinking", text: b.thinking });
          // When it started (a subagent's clock counts from it), what it says it does, and
          // the background task a stop call names.
          else if (b.type === "tool_use") {
            const it = tool(feed, b.id, b.name, detailOf(b.input));
            it.at ??= at;
            it.about ??= typeof b.input?.description === "string" ? b.input.description : "";
            if (/^(TaskStop|KillShell|KillBash)$/.test(b.name)) it.stops = b.input?.task_id ?? b.input?.shell_id;
          }
        }
      }
    },
  },

  grok: {
    name: "Grok",
    title: "Grok",
    glyph: "icons/grok.svg",
    tint: (t) => t.foreground,
    is: (p) => p?.app === "grok-build" || p?.program?.key === "grok",
    // The messages it holds while at work are listed above its input (its queue): the chat
    // reads them off its screen and lists them too, each with Send now (see queueList).
    queue: true,
    // Its subagents' own sessions sit beside its own (<folder>/<child session>/updates.jsonl).
    async subagents(path, entries) {
      const dir = path.replace(/\/[^/]+\/updates\.jsonl$/, "");
      const out = new Map();
      for (const w of entries) {
        if (!w.child) continue;
        const text = (await exec("tail", ["-c", "262144", `${dir}/${w.child}/updates.jsonl`]).catch(() => ({ stdout: "" }))).stdout;
        const last = grokStep(text);
        if (last) out.set(w.id, last);
      }
      return out;
    },
    wanted: (line) => GROK_WANTED.test(line),
    // Grok lists its running sessions in ~/.grok/active_sessions.json, by process; each
    // session folder has updates.jsonl, the conversation as ACP session updates.
    async find(info) {
      const pid = info.foreground?.pid;
      const all = JSON.parse((await readTextFile(`${home()}/.grok/active_sessions.json`)) ?? "[]");
      const s = Array.isArray(all) ? all.find((x) => x.pid === pid) : null;
      return newest('"$HOME"/.grok/sessions/*/"$1"/updates.jsonl', s?.session_id);
    },
    session: (path) => path?.split("/").slice(-2, -1)[0],
    resume: (id) => ["grok", ...(id ? ["--resume", id] : [])],
    // Its reasoning effort (set with /effort or /model) isn't in updates.jsonl: the
    // session's summary.json, beside it, has it.
    async effort(path) {
      const s = JSON.parse((await readTextFile(path.replace(/updates\.jsonl$/, "summary.json"))) ?? "null");
      return s?.reasoning_effort ?? null;
    },
    // Its model and effort before it has a session file (none is written until you send
    // something), as its input's bottom border shows them ("Grok 4.7 (high) ·
    // always-approve"), spelt as its session spells them: grok-4.7.
    screenModel(text) {
      const m = text.split("\n").map((l) => l.match(/─ ([A-Z][^─·()]*\d[^─·()]*?)(?: \((\w+)\))? · [^─]*─╯\s*$/)).findLast(Boolean);
      return m ? { model: m[1].toLowerCase().replace(/ /g, "-"), effort: m[2] ?? null } : null;
    },
    parse(e, feed) {
      const u = e.params?.update;
      if (!u) return;
      const at = e.timestamp ? e.timestamp * 1000 : null;
      switch (u.sessionUpdate) {
        case "user_message_chunk": {
          // The model it answers your message with.
          if (u._meta?.modelId) feed.model = u._meta.modelId;
          const note = grokNote(u.content?.text ?? "");
          if (note === undefined) append(feed, "user", u.content?.text, at);
          else if (note) push(feed, { kind: "note", text: note });
          return;
        }
        case "agent_message_chunk": append(feed, "text", u.content?.text); return;
        case "agent_thought_chunk": append(feed, "thinking", u.content?.text); return;
        case "tool_call": {
          const meta = u._meta?.["x.ai/tool"];
          tool(feed, u.toolCallId, meta?.label || u.title, detailOf(u.rawInput) || (meta?.label ? u.title : ""));
          return;
        }
        case "tool_call_update": {
          if (u.status !== "completed" && u.status !== "failed") return;
          const out = u.rawOutput ?? u.content;
          // A subagent started in the background, or a call sent there (a command, a
          // monitor): it runs on until Grok says it finished (below).
          const sub = textOf(out).match(/Subagent started in background\.\s*subagent_id:\s*(\S+)/);
          if (sub) return void (feed.calls ??= new Map()).set(sub[1], u.toolCallId);
          if (feed.held?.has(u.toolCallId)) return;
          endTool(feed, u.toolCallId, u.status === "failed" ? "failed" : "done", out);
          return;
        }
        case "task_backgrounded": {
          (feed.held ??= new Set()).add(u.tool_call_id);
          (feed.calls ??= new Map()).set(u.task_id, u.tool_call_id);
          const it = feed.tools.get(u.tool_call_id);
          if (it) it.status = "running";
          return;
        }
        case "task_completed": {
          const k = u.task_snapshot ?? {};
          const call = feed.calls?.get(k.task_id);
          if (call) {
            feed.held?.delete(call);
            endTool(feed, call, k.status === "failed" || (k.exit_code != null && k.exit_code !== 0) ? "failed" : "done", k.output);
          }
          work(feed).delete(k.task_id);
          return;
        }
        // Grok's whole list of its background commands and monitors, each time it changes.
        case "background_tasks":
          for (const [id, w] of work(feed)) if (w.type === "command" || w.type === "monitor") work(feed).delete(id);
          for (const k of u.tasks ?? []) {
            if (k.status !== "running") continue;
            const monitor = k.kind === "monitor";
            work(feed).set(k.task_id, {
              id: k.task_id, type: monitor ? "monitor" : "command",
              title: k.description || String(k.display_command ?? k.command ?? "").replace(/^\[\w+\]\s*/, ""),
              detail: monitor ? "" : String(k.command ?? "").split("\n")[0], at: Date.parse(k.started_at) || at,
            });
          }
          return;
        case "subagent_spawned":
          work(feed).set(u.subagent_id, { id: u.subagent_id, type: "subagent", title: u.description || u.subagent_type || "Subagent", at, child: u.child_session_id });
          return;
        case "subagent_finished": {
          work(feed).delete(u.subagent_id);
          const call = feed.calls?.get(u.subagent_id);
          if (call) endTool(feed, call, u.status === "completed" ? "done" : u.status === "cancelled" ? "stopped" : "failed", u.output);
          return;
        }
        // A loop: a prompt Grok runs again on a schedule, until it's deleted.
        case "scheduled_task_created":
          work(feed).set(u.task_id, { id: u.task_id, type: "loop", title: String(u.prompt ?? "").split("\n")[0], every: u.human_schedule, next: Date.parse(u.next_fire_at) || null, at });
          return;
        case "scheduled_task_deleted": work(feed).delete(u.task_id); return;
        case "turn_completed": {
          const last = feed.items[feed.items.length - 1];
          if (last) last.closed = true;
          if (u.stop_reason === "cancelled") push(feed, { kind: "note", text: "Stopped" });
          return;
        }
        // While it compacts the conversation, the chat says so (feed.compacting).
        case "auto_compact_started": feed.compacting = true; return;
        case "auto_compact_failed": case "auto_compact_cancelled": feed.compacting = false; return;
        case "auto_compact_completed": feed.compacting = false; push(feed, { kind: "note", text: "Context compacted" }); return;
      }
    },
  },

  codex: {
    name: "Codex",
    title: "Codex",
    glyph: ICON("codex"),
    tint: (t) => t.blue,
    is: (p) => p?.program?.key === "codex" || /^codex/.test(p?.app ?? ""),
    wanted: (line) => line.includes('"item_completed"') || line.includes('"turn_aborted"') || line.includes('"turn_context"'),
    // While it compacts the conversation, its status line says so. Its rollout says nothing
    // until it's done.
    compacting: /^•\s+Compacting context \(\d[^)]*\)\s*$/,
    // Its model and effort before it has a rollout (none is written until you send
    // something), as the status line under its input shows them ("GPT-6.2-Sol ultra fast ·
    // ~/code", "fast" or "Fast" by its version), spelt as its rollout spells them: gpt-6.2-sol.
    screenModel(text) {
      const m = text.split("\n").map((l) => l.match(/^ {2}(\S*\d\S*)(?: (?!fast\b)([a-z]+))?(?: \w+)? · [~/]/i)).findLast(Boolean);
      return m ? { model: m[1].toLowerCase(), effort: m[2] ?? null } : null;
    },
    // Stopped, it keeps nothing of your message, not even in its input (see stop).
    dropsOnStop: true,
    // Codex writes ~/.codex/sessions/<y>/<m>/<d>/rollout-<time>-<id>.jsonl, and logs which
    // process wrote each session: a terminal's is the newest its Codex wrote since the
    // terminal started. Without those logs (Codex in its shared daemon, or quiet for the two
    // days or so they last), it's the newest the Codex CLI started for you in the terminal's
    // folder after the terminal started, and not one the logs give to another Codex terminal.
    // (Two Codex terminals in one folder that both run in the daemon can't be told apart
    // that way: each shows the newest.)
    async find(info) {
      // Resumed (as a folder change does): its argv names the session.
      const argv = info.argv ?? [];
      const at = argv.indexOf("resume");
      if (at >= 0 && ID.test(argv[at + 1] ?? "")) return newest('"$HOME"/.codex/sessions/*/*/*/rollout-*-"$1".jsonl', argv[at + 1]);
      const pid = info.foreground?.pid;
      if (Number.isInteger(pid)) {
        const logged = await exec("/bin/sh", ["-c",
          'for id in $(sqlite3 -readonly "file:$HOME/.codex/logs_2.sqlite?mode=ro" "select thread_id from logs ' +
          "where process_uuid like 'pid:$1:%' and thread_id is not null and ts >= $2 group by thread_id order by max(ts) desc limit 10\" 2>/dev/null); do " +
          'f=$(ls -t "$HOME"/.codex/sessions/*/*/*/rollout-*-"$id".jsonl 2>/dev/null | head -1); if [ -n "$f" ]; then ' + CODEX_META + "; fi; done",
          "sh", String(pid), String(Math.floor((info.created_ms ?? 0) / 1000))]).catch(() => ({ stdout: "" }));
        const own = codexOwn(logged.stdout)[0];
        if (own) return own.path;
      }
      const r = await exec("/bin/sh", ["-c",
        'for f in $(ls -t "$HOME"/.codex/sessions/*/*/*/rollout-*.jsonl 2>/dev/null | head -40); do ' + CODEX_META + "; done"]);
      const cwd = info.foreground?.cwd ?? info.cwd;
      const born = (info.created_ms ?? 0) - 60_000;
      // The sessions the logs give to the other live Codex terminals' own processes.
      const others = terminals().filter((k) => k.address !== info.address && k.state === "live" && /codex/i.test(`${k.program?.key ?? ""} ${k.agent ?? ""}`)
        && Number.isInteger(k.foreground?.pid)).map((k) => `process_uuid like 'pid:${k.foreground.pid}:%'`);
      const taken = !others.length ? [] : (await exec("/bin/sh", ["-c",
        `sqlite3 -readonly "file:$HOME/.codex/logs_2.sqlite?mode=ro" "select distinct thread_id from logs where thread_id is not null and (${others.join(" or ")})" 2>/dev/null`])
        .catch(() => ({ stdout: "" }))).stdout.split("\n").filter(Boolean);
      for (const { path, cwd: field } of codexOwn(r.stdout)) {
        if (field !== `"cwd":${JSON.stringify(cwd)}`) continue;
        if (taken.some((id) => path.endsWith(`-${id}.jsonl`))) continue;
        const m = path.match(/rollout-(\d+)-(\d+)-(\d+)T(\d+)-(\d+)-(\d+)/);
        const started = m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
        if (started >= born) return path;
      }
      return null;
    },
    session: (path) => path?.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/)?.[1],
    resume: (id) => ["codex", ...(id ? ["resume", id] : [])],
    // Each subagent is a session of its own: rollout-<time>-<its thread>.jsonl.
    async subagents(_path, entries) {
      const out = new Map();
      for (const w of entries) {
        w.file ??= await newest('"$HOME"/.codex/sessions/*/*/*/rollout-*-"$1".jsonl', w.id);
        if (!w.file) continue;
        const last = codexStep((await exec("tail", ["-c", "262144", w.file]).catch(() => ({ stdout: "" }))).stdout);
        if (last) out.set(w.id, last);
      }
      return out;
    },
    parse(e, feed) {
      const p = e.payload;
      // Each turn starts by naming the model it runs, and its reasoning effort.
      if (e.type === "turn_context" && p?.model) return void Object.assign(feed, { model: p.model, effort: p.effort ?? null });
      if (e.type !== "event_msg" || !p) return;
      if (p.type === "turn_aborted") return void push(feed, { kind: "note", text: "Stopped" });
      if (p.type !== "item_completed" || !p.item) return;
      const it = p.item;
      const text = (blocks) => (blocks ?? []).map((b) => b.text ?? "").join("\n").trim();
      switch (it.type) {
        case "UserMessage": { const s = text(it.content); if (s) push(feed, { kind: "user", text: s, at: stamp(e.timestamp) }); return; }
        case "AgentMessage": { const s = text(it.content); if (s) push(feed, { kind: "text", text: s }); return; }
        case "Reasoning": { const s = (it.summary_text ?? []).join("\n\n").trim(); if (s) push(feed, { kind: "thinking", text: s }); return; }
        case "CommandExecution":
          tool(feed, it.id, "Shell", shellCommand(it.command));
          endTool(feed, it.id, String(it.exit_code) === "0" && it.status !== "failed" ? "done" : "failed", it.aggregated_output);
          return;
        case "FileChange": {
          const paths = Object.keys(it.changes ?? {});
          tool(feed, it.id, "Edit", paths.join(", "));
          endTool(feed, it.id, it.status === "failed" ? "failed" : "done", paths.map((f) => `${it.changes[f]?.type ?? "update"} ${f}`).join("\n"));
          return;
        }
        case "McpToolCall":
          tool(feed, it.id, [it.server, it.tool].filter(Boolean).join(" · "), detailOf(it.arguments));
          endTool(feed, it.id, it.status === "failed" || it.error ? "failed" : "done", it.result?.content ?? it.error?.message);
          return;
        case "ContextCompaction": push(feed, { kind: "note", text: "Context compacted" }); return;
        // A subagent: started, given more to do (interacted), or done with it (completed).
        case "SubAgentActivity": {
          const id = it.agent_thread_id;
          if (!id) return;
          const name = String(it.agent_path ?? "").split("/").pop().replace(/_/g, " ") || "Subagent";
          if (it.kind === "completed") return void endTool(feed, id, "done");
          const item = tool(feed, id, "Subagent", name);
          item.at ??= stamp(e.timestamp);
          if (!work(feed).has(id)) work(feed).set(id, { id, type: "subagent", title: name, at: stamp(e.timestamp) });
          item.status = "running";
          return;
        }
      }
    },
  },
  antigravity: {
    name: "Antigravity",
    title: "Antigravity",
    glyph: ICON("antigravity"),
    // Its program: agy.
    bin: "agy",
    is: (p) => p?.program?.key === "antigravity" || p?.app === "antigravity",
    // Stopped, it keeps nothing of your message in its input.
    dropsOnStop: true,
    // The block herdr-core reports for it that can be none: "Approve plan", when its turn
    // ended on a file it wrote for you to review, its message box open and nothing asked.
    // At its prompt then (see OPEN).
    openWhenBlocked: /^Approve plan$/,
    // A panel it opens under its input (/mcp, /model, /usage) takes the keys typed while it's
    // open: a message goes nowhere (or into the panel's search), and its Enter picks the
    // panel's row. Each panel names its keys in a line of its own, Esc and what it does there
    // among them ("Keyboard: ↑/↓ Navigate  enter Actions  esc Exit", "↑/↓ Scroll · … · esc
    // Close"); its menu of commands names no Esc ("↑/↓ Navigate · enter Select · tab
    // Complete"), its footer at work no such word ("esc to cancel"). See closePanel.
    panel: /(?:^|\s)esc [A-Z]/,
    // What its input shows while empty: a hint for its mode, not text ("Auto mode: edits &
    // safe commands auto-approved (shift+tab to cycle)"). Text there the chat didn't type is
    // taken out before a message goes in (see takeDraft).
    emptyHint: /\(shift\+tab to cycle\)$/,
    // What takes the messages it holds while at work in at once, as one ("alt+m to send
    // immediately"): what it was running goes on in the background.
    sendNow: ["alt+m"],
    // Its conversation file doesn't name the model: the line under its input always does
    // ("auto · Gemini 4 Neon · high", with its tasks after, when it has some running).
    modelOnScreen: true,
    screenModel(text) {
      const last = text.split("\n").filter((l) => l.trim() && !l.startsWith("[hc]")).pop() ?? "";
      const m = last.match(/(?:^|\s{2,})(?:[a-z][\w-]* · )?([A-Z][^·]*?[^\s·]) · (low|medium|high|xhigh|max)(?: · [^·]+)*\s*$/);
      return m ? { model: m[1], effort: m[2] } : null;
    },
    // Each running agy holds a lock named for its conversation open
    // (~/.gemini/antigravity-cli/presence/<id>.lock), from your first message in it.
    async find(info) {
      const pid = info.foreground?.pid;
      if (!Number.isInteger(pid)) return null;
      const r = await exec("/bin/sh", ["-c", '/usr/sbin/lsof -p "$1" -Fn 2>/dev/null | sed -n "s#^n.*/presence/\\(.*\\)\\.lock\\$#\\1#p" | head -1', "sh", String(pid)]);
      const id = r.stdout.trim();
      if (!ID.test(id)) return null;
      const path = `${home()}/.gemini/antigravity-cli/conversations/${id}.db`;
      return (await exec("test", ["-f", path]).catch(() => ({ code: 1 }))).code === 0 ? path : null;
    },
    // When its process started: what an earlier one had going in the background went with it.
    started: (info) => processStart(info.foreground?.pid),
    session: (path) => path?.match(/([0-9a-f-]{36})\.db$/)?.[1],
    resume: (id) => ["agy", ...(id ? ["--conversation", id] : [])],
    // Its swarm, where it leads one or works in one (see agySwarm).
    swarm: agySwarm,
    // What each subagent and swarm worker listed is doing, from the end of its conversation,
    // beside this one.
    async subagents(path, entries) {
      const out = new Map();
      for (const w of entries) {
        if (!w.child || !ID.test(w.child)) continue;
        const rows = await agySteps(path.replace(/[^/]+$/, `${w.child}.db`), "idx, step_type, status, hex(step_payload)", "where idx >= (select max(idx) from steps) - 1");
        const last = rows?.[rows.length - 1];
        if (last) out.set(w.id, { doing: agyDoing(Number(last[1]), Number(last[2]), protobuf(unhex(last[3] ?? ""))) });
      }
      return out;
    },
    // Its conversation isn't a file of lines (see AGY): each read takes the steps after the
    // last one it took, and again any result still running. A reply still being written is
    // taken once it's done (a later step means it went no further), so what follows it
    // shows after it.
    async read(feed) {
      const s = feed.agy?.path === feed.path ? feed.agy : (feed.agy = { path: feed.path, last: -1, live: new Map() });
      const again = [...s.live.keys()];
      const where = s.last < 0 ? "" : `where idx > ${s.last}${again.length ? ` or idx in (${again.join(",")})` : ""}`;
      let take = ((await agySteps(feed.path, "idx, length(step_payload)", where)) ?? []).map(([i, n]) => [Number(i), Number(n)]);
      if (!take.length) return false;
      // The first read: the last steps, up to AGY_FIRST and AGY_BYTES. Later ones: the first
      // steps up to AGY_BYTES. One at least.
      let bytes = 0;
      if (s.last < 0) {
        let from = take.length;
        while (from > 0 && take.length - from < AGY_FIRST && (from === take.length || bytes + take[from - 1][1] <= AGY_BYTES)) bytes += take[--from][1];
        if (from > 0) feed.cut = true;
        take = take.slice(from);
      } else {
        let to = 0;
        while (to < take.length && (to === 0 || bytes + take[to][1] <= AGY_BYTES)) bytes += take[to++][1];
        take = take.slice(0, to);
      }
      const rows = await agySteps(feed.path, "idx, step_type, status, hex(step_payload)", `where idx in (${take.map(([i]) => i).join(",")})`);
      if (!rows?.length) return false;
      let changed = false;
      for (const [i, row] of rows.entries()) {
        const [idx, type, status, hex] = [Number(row[0]), Number(row[1]), Number(row[2]), row[3] ?? ""];
        if (type === AGY.reply && status === AGY.writing && i === rows.length - 1) break;
        const sig = `${status}:${hex.length}`;
        if (s.live.get(idx) !== sig || idx > s.last) {
          try {
            const step = protobuf(unhex(hex));
            agyStep(feed, type, status, step);
            // Its turn is over at a reply that calls nothing, or parked on the swarm's board.
            if (idx > s.last && type !== AGY.notice) {
              s.over = (type === AGY.reply && status === AGY.done && !pbMsg(step, 20)?.get(7)?.length)
                || (type === AGY.result && pbText(pbMsg(pbMsg(step, 5), 4), 2) === "swarm_wait");
            }
          } catch (err) { console.log(`whitby chat: antigravity step ${idx}: ${err}`); }
          changed = true;
        }
        if (type === AGY.result && !agyOver(status)) s.live.set(idx, sig);
        else s.live.delete(idx);
        s.last = Math.max(s.last, idx);
      }
      // Its turn over while its subagents work on: the chat says it waits on them.
      feed.waitingOn = s.over ? [...work(feed).values()].filter((w) => w.type === "subagent").length : 0;
      return changed;
    },
  },
};

// A terminal herdr has made a pane for that herdr-core hasn't listed yet: for a moment after
// a tab opens, nothing says what it runs.
export function unlisted(p) {
  return Boolean(p?.terminal) && !p.terminal.includes("/") && !terminals().some((k) => k.address === p.terminal);
}

// The kind of agent a pane runs, when the chat can read it. Until a new agent's own
// process is up, its terminal runs the login shell that starts it (and whatever the
// shell's profile runs): then it goes by what the terminal was started with (its argv), so
// a starting agent is never taken for a shell. Once the agent exits, herdr's launcher
// leaves a plain interactive shell (`zsh -li`) in front: that's a shell again.
export function kindOf(p) {
  if (!p?.terminal || p.terminal.includes("/")) return null;
  const now = Object.keys(KINDS).find((k) => KINDS[k].is(p));
  if (now) return now;
  if (p.program?.agent) return null;
  const k = terminals().find((x) => x.address === p.terminal);
  const front = k?.foreground?.argv ?? [];
  if (front.length === 2 && /^-(li|il|i)$/.test(front[1])) return null;
  const names = (k?.argv ?? []).map((a) => String(a).split("/").pop());
  return Object.keys(KINDS).find((kind) => names.includes(KINDS[kind].bin ?? kind)) ?? null;
}
