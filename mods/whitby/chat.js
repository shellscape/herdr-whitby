// Whitby Chat's agent page: the shown agent as a conversation, after Grok Bot's chat, in
// place of its terminal. Everything around it is Whitby's: the sidebar picks the agent,
// the header names it and the footer has its keys, usage and figures.
//
// The agent still runs in its terminal. The chat reads the session its CLI writes (see
// chat-agents.js), and the composer types into the terminal with `hc send`, as you would.
// Stop is `hc interrupt`; the message it stopped goes back in the reply box (see stop). An
// agent opens on its chat and stays there until you press the view key (cmd-`), which
// switches it to its terminal and back; Whitby never switches on its own. A shell or an
// agent the chat can't read shows its terminal, having no chat. Messages go only to an
// agent at its prompt or at work, never into one of its dialogs.

import { div, svg, image, PathBuilder } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, TextView } from "gpui-base";
import { hc, exec, home, layout, run, notify, window, terminals, panes, pickFolder, shared, setShared, nextCommand } from "herdr";
import { palette, alpha, icon, stateOf, reportOf, children, subStatus, childTitle, paneTitle, ASKING, OPEN, seenStatus, MODEL, EFFORT, SWARMING, STATE, TERMINAL } from "./kit.js";
import { current, shownIn } from "./header.js";
import { KINDS, kindOf, unlisted, fromAgent } from "./chat-agents.js";
import { readDialog, answerKeys, screenTail, readPalette, readQueue, isCompacting, readInput, readPanel, LINKS } from "./chat-screen.js";

const MONO = "Geist Mono";
// Whitby's corners: 4px on bubbles, cards and controls (only status dots are round).
const RADIUS = 4;
// The conversation column, centered, as Grok Bot keeps it.
const COLUMN = 760;
// A new time line when this long has passed between messages.
const GAP = 30 * 60 * 1000;
// How much of a session to read when the chat first opens it, and how many items to keep.
const TAIL = 1_500_000, KEEP = 400;
// The chat's clock. Every TICK it sends what's queued, reads the shown agent's session when
// SHOWN has passed and every other chat agent's when BACKGROUND has (so a click shows it at
// once), and looks for a session's file again after REFIND (a new session after /clear).
const TICK = 200, SHOWN = 600, BACKGROUND = 4000, REFIND = 10_000;
// A read that isn't back after STUCK never will be (Herdr leaves a cancelled task's promise
// pending for ever): the chat then reads that agent afresh (see tick). Each of a read's
// commands has 30 seconds at most.
const STUCK = 120_000;
// How often the shown agent's subagents at work are read (see KINDS.claude.subagents).
const SUBAGENTS = 2000;
// How often an agent's reasoning effort is read, where its session file doesn't say it
// (see KINDS.grok.effort).
const EFFORT_READ = 2000;
// How often an agent's screen is read for its model while it has no session file (see
// KINDS.claude.screenModel), or all along where its session doesn't name it (Antigravity's).
const MODEL_READ = 2000;
// How often the agent's slash-command menu is read again while it shows (see syncSlash).
const SLASH_READ = 300;
// How long after a chip opens or closes the chat holds what's on screen (see viewport).
const HOLD = 400;
// How often the screen of an agent that's starting or asking something is read, so its
// question shows in the chat (chat-screen.js).
const SCREEN = 500, SCREEN_BACKGROUND = 2000;
// How often the shown agent's queue is read off its screen (Grok's): at work, else; and how
// long after opening it there (it was folded) before trying again; and how long after your
// last scroll of its list the keyboard goes back to its input (see scrollQueue).
const QUEUE_READ = 500, QUEUE_IDLE = 2000, QUEUE_OPEN = 5000, QUEUE_HOLD = 1000;
// How often the shown agent's status line is read while it works, for whether it's
// compacting its context (see KINDS' compacting).
const COMPACT_READ = 1000;
// How long an answered prompt's card waits for its agent to report back.
const ANSWER_HOLD = 20_000;
// How long a message that went in while its agent was at work shows as sent before it shows
// as queued, if the agent hasn't taken it by then (see outgoing); and how many sent messages
// a stop looks for in the agent's input (see stop).
const HELD_AFTER = 1500, SENT_KEPT = 5;
// How long an agent that keeps what it hasn't taken in the chat (KINDS' keepUnsent) is at its
// prompt, after a message went in or after it last worked, with its session read since and
// not showing the message, before the message shows as not sent (see unsent); the states
// that are at its prompt; and the key those messages are saved under (see saveUnsent).
const UNSENT_AFTER = 10_000, AT_PROMPT = new Set(["idle", "done", "error"]), UNSENT_KEY = "unsent";

const ICON_LOADER = "mods/whitby/icons/loader-circle.svg";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The states in which an agent is at its own prompt or at work, so a message can go in: a
// turn that failed (error) leaves it at its prompt too, and only a message starts it again.
// An agent that hasn't reported yet may be showing a dialog of its own first (a trust
// prompt, an update offer) and a blocked one is asking something: Enter would answer either.
const READY = new Set(["idle", "working", "done", "error"]);

// The agent the page shows, if it's one the chat reads: the header's pane, or a sub-agent
// shown in it; with another pane of its tab focused (a split), the tab's agent. `ready`: at
// its prompt or at work, so a message can go in. `sub`: a shown sub-agent, which has no
// pane of its own to move.
function shownAgent() {
  const pane = current();
  const k = shownIn(pane);
  let p = k ? { ...pane, terminal: k.address, program: k.program, app: k.agent, status: k.status, cwd: k.cwd } : pane;
  if (!k && pane && !kindOf(pane)) p = panes().find((x) => x.tab === pane.tab && x.pane !== pane.pane && kindOf(x)) ?? pane;
  const kind = kindOf(p);
  return kind ? { p, kind, address: p.terminal, ready: READY.has(p.status), sub: Boolean(k) } : null;
}

// What the chat shows: the shown agent, unless you switched it to its terminal. Whitby
// doesn't switch on its own: an agent is on its chat until you press the view key.
function chatTarget() {
  const a = shownAgent();
  return a && !(shared(TERMINAL) ?? []).includes(a.address) ? a : null;
}

// The view key: the shown agent (the tab's, from any of its panes) between its chat and
// its terminal.
export function toggleView() {
  const a = shownAgent();
  if (!a) return;
  const list = shared(TERMINAL) ?? [];
  setShared(TERMINAL, list.includes(a.address) ? list.filter((x) => x !== a.address) : [...list, a.address]);
  showChat({});
}

// The view key arrives as the mod command whitby.view (keys.json); the sidebar, always on
// screen, listens for it. The loop touches its cx before acting, so a reloaded build's loop
// ends there instead of acting too (herdr ends an old build's loop at its next cx use).
export function listenForView(cx) {
  cx.spawn(async (cx) => {
    for (;;) {
      const command = await nextCommand();
      cx.notify();
      if (command === "view") toggleView();
    }
  });
}

// In Whitby Chat, picks the chat or the terminal for a tab you're about to show (a click
// in the sidebar), before it shows, so its terminal never flashes on the way to its chat:
// the chat for the tab's agent, unless you switched it to its terminal; else the terminal.
export function showTabView(tab) {
  const stack = find(layout(), "agent-view");
  if (!stack || !tab) return;
  const agent = panes().find((p) => p.tab === tab.id && kindOf(p));
  const want = agent && !(shared(TERMINAL) ?? []).includes(agent.terminal) ? "chat" : "main";
  if (stack.active !== want) run("layout.select", { stack: "agent-view", child: want });
}

// In Whitby Chat, shows the chat or the terminal for the shown agent (the "agent-view"
// stack). The sidebar calls this as it draws, as it does showHome.
export function showChat(v) {
  const stack = find(layout(), "agent-view");
  if (!stack) return;
  // A tab that has just opened isn't listed yet: it stays on the (blank) chat until it is,
  // rather than flashing its terminal before its agent shows.
  const pane = current();
  const want = chatTarget() || (unlisted(pane) && !shownIn(pane)) ? "chat" : "main";
  if (stack.active === want) { v.chatAsked = null; return; }
  if (v.chatAsked === want) return;
  v.chatAsked = want;
  run("layout.select", { stack: "agent-view", child: want });
}

export function initChat(v, cx) {
  v.feeds = new Map();
  v.inputs = new Map();
  v.typed = new Map();
  // The message from you that ↑ or ↓ put in the reply box, by agent (see recall).
  v.recall = new Map();
  // The reply boxes the microphone started dictation in, till it's stopped with the microphone
  // or by saying SAY_SEND, or the box loses focus: no placeholder there, under the words the
  // Mac is still working out, and SAY_SEND at the end sends (see micButton).
  v.dictating = new Set();
  // Messages waiting for their agent to be ready, and ones sent that its session doesn't
  // have yet, by address.
  v.queue = new Map();
  v.pending = new Map();
  v.flushing = new Set();
  // The last few messages each agent was sent (SENT_KEPT), by address, for a stop to give
  // back (see stop).
  v.sent = new Map();
  // Messages to Antigravity its session didn't show yet when the chat last stopped (see
  // saveUnsent).
  restoreUnsent(v);
  // What each agent that's starting or asking shows on its screen ({ dialog, tail }), the
  // ones being answered now, and the ones whose free-text option you picked: the composer
  // types your answer into that field.
  v.screens = new Map();
  v.answering = new Set();
  v.freeText = new Set();
  // The prompt each agent was answered on ({ key, dialog, at }, see promptKey), so a prompt
  // is answered once and its card stays, answered, until the agent reports back; and the
  // agents whose prompt changed on screen as you answered it.
  v.answered = new Map();
  v.changed = new Set();
  v.open = new Set();
  // The background-work lists you opened (each starts folded to its summary line), and how
  // far down you scrolled each, by agent (see workList).
  v.workOpen = new Set();
  v.workTop = new Map();
  // The swarm panels you opened (each starts folded), the member each one's board shows the
  // posts of, and the posts you opened whole (see swarmPanel).
  v.swarmOpen = new Set();
  v.swarmFilter = new Map();
  v.swarmPosts = new Set();
  v.swarmMore = new Map();
  // The queue each agent shows on its screen (Grok's, see readQueue), the queue lists you
  // folded (each starts open), and the row being sent now, by agent (see queueList); the
  // scrolling of each one's list under way, and the wheel's travel short of a row (see
  // scrollQueue).
  v.agentQueues = new Map();
  v.queueShut = new Set();
  v.pushing = new Map();
  v.queueScroll = new Map();
  v.queueWheel = new Map();
  // Agents at work that their status line says are compacting their context, by address.
  v.compacting = new Map();
  v.lift = 0;
  v.viewH = 0;
  v.contentH = 0;
  // Each agent's conversation height and how far up you'd scrolled it, as they were when you
  // left it ({ height, lift }, see viewport).
  v.views = new Map();
  // The agent's slash-command menu, by agent (see syncSlash), and each agent's input taking
  // one thing at a time (see lane).
  v.slash = new Map();
  v.lanes = new Map();
  // The agents whose reply box has the keyboard; and the chat's own hold on it: a click on
  // the chat where nothing else takes the keyboard (empty space) gives it to the chat, whose
  // keys then go to the reply box (see typeIntoComposer).
  v.typing = new Set();
  v.chatFocus = cx.focus_handle();
  // While the menu shows, ↑, ↓ and Tab are its: bound where the reply box's field sits in it,
  // so they win over the field's own.
  try {
    cx.bind_keys(["up", "down", "tab"].map((key) => ({ keystroke: key, action: `whitby_slash_${key}`, context: "WhitbySlash > Input" })));
  } catch (err) {
    console.log(`whitby chat: slash keys: ${err}`);
  }
  // While the reply box is empty, or holds a message ↑ put back unchanged, ↑ and ↓ go
  // through the messages you sent (see recall).
  try {
    cx.bind_keys(["up", "down"].map((key) => ({ keystroke: key, action: `whitby_recall_${key}`, context: "WhitbyRecall > Input" })));
  } catch (err) {
    console.log(`whitby chat: recall keys: ${err}`);
  }
  // ⌘↑ and ⌘↓: the top and the bottom of the conversation, except in the reply box, where
  // they keep their own meaning (the start and end of your text). ⌃C: Stop, while the agent
  // works, wherever the chat has the keyboard, the reply box too (with words in it, where the
  // button is Send).
  try {
    cx.bind_keys([
      { keystroke: "cmd-up", action: "whitby_chat_top", context: "WhitbyChat" },
      { keystroke: "cmd-down", action: "whitby_chat_bottom", context: "WhitbyChat" },
      ...["WhitbyChat", "WhitbyChat > Input"].map((context) => ({ keystroke: "ctrl-c", action: "whitby_chat_stop", context })),
    ]);
  } catch (err) {
    console.log(`whitby chat: keys: ${err}`);
  }
  cx.timer.every(TICK, (cx) => tick(v, cx));
  tick(v, cx);
}

// UTF-8 bytes in a string: how far a read got into the file.
function bytes(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
    else n += 3;
  }
  return n;
}

function newFeed(kind) {
  return { kind, path: null, startedAt: 0, stale: null, freshAt: 0, foundAt: 0, readAt: 0, offset: 0, items: [], tools: new Map(), work: new Map(), agents: new Map(), agentsAt: 0, effortAt: 0, screenAt: 0, reading: false, readStart: 0, loaded: false, cut: false, compacting: false, moved: false, swarm: null, swarmAt: 0, swarmKey: "", swarmLook: null, swarmSeen: null, swarmFx: [] };
}

// Every chat agent in the window: each pane's, and a sub-agent shown in one.
function chatAgents() {
  const list = panes().map((p) => ({ p, kind: kindOf(p), address: p.terminal })).filter((a) => a.kind);
  const shown = shownAgent();
  if (shown && !list.some((a) => a.address === shown.address)) list.push(shown);
  return list;
}

// Each agent gets its composer and its conversation before you click it, so the chat is
// there at once. The shown one is read often, the rest now and then; while the window is out
// of sight, only first loads happen. Queued messages go whenever their agent is ready.
function tick(v, cx) {
  if (!find(layout(), "agent-view")) return;
  // The chat or the terminal, as the shown agent's view is set (see showChat).
  showChat(v);
  const shown = chatTarget()?.address;
  // In front, or on screen while another app has the keyboard: the chat is there to be watched.
  const front = window()?.active !== false || window()?.visible === true;
  const now = Date.now();
  // The Mac keeps the words it's still working out to itself, telling the reply box nothing
  // till the box loses focus, though they're in it: SAY_SEND is looked for in it here.
  for (const address of v.dictating) if (SAY_SEND.test(v.inputs.get(address)?.value() ?? "")) saidSend(v, address, cx);
  for (const a of chatAgents()) {
    if (!v.inputs.has(a.address)) composer(v, a.address);
    flush(v, a.address, cx);
    if (READY.has(a.p.status)) { v.screens.delete(a.address); v.freeText.delete(a.address); v.answered.delete(a.address); v.changed.delete(a.address); }
    // An answer the agent never reported back on (it went away, say) stops holding its card.
    else if (now - (v.answered.get(a.address)?.at ?? now) > ANSWER_HOLD) v.answered.delete(a.address);
    else {
      const sc = v.screens.get(a.address);
      if (!sc?.reading && now - (sc?.readAt ?? 0) >= (a.address === shown ? SCREEN : SCREEN_BACKGROUND)) readScreen(v, a.address, cx);
    }
    let feed = v.feeds.get(a.address);
    if (!feed || feed.kind !== a.kind) {
      feed = carried(v, a) ?? newFeed(a.kind);
      v.feeds.set(a.address, feed);
      if (v.moved?.feed === feed) { v.moved = null; feed.moved = true; }
    }
    if (front && a.address === shown && KINDS[a.kind].queue) {
      const q = v.agentQueues.get(a.address);
      if (!q?.reading && now - (q?.readAt ?? 0) >= (a.p.status === "working" ? QUEUE_READ : QUEUE_IDLE)) readAgentQueue(v, a.address, cx);
    }
    if (a.p.status !== "working") v.compacting.delete(a.address);
    else if (front && a.address === shown && KINDS[a.kind].compacting) {
      const c = v.compacting.get(a.address);
      if (!c?.reading && now - (c?.readAt ?? 0) >= COMPACT_READ) readCompacting(v, a.address, a.kind, cx);
    }
    // A read that never came back held the chat where it was: a new feed, read from the start
    // (what the lost read still does goes to the old one).
    if (feed.reading && now - feed.readStart > STUCK) {
      feed = newFeed(a.kind);
      v.feeds.set(a.address, feed);
    }
    // Out of sight (minimized, hidden, covered or on another Space), only a first load: the
    // rest waits until you come back.
    if (!front && feed.loaded) continue;
    if (!feed.reading && now - feed.readAt >= (a.address === shown ? SHOWN : BACKGROUND)) refresh(v, feed, a.address, cx);
  }
  // A chat coming into view takes the keyboard in its reply box (again on the next tick, in
  // case its box wasn't drawn yet).
  if (shown !== v.focusFor || v.focusAgain) {
    v.focusAgain = shown !== v.focusFor;
    v.focusFor = shown;
    if (shown) v.inputs.get(shown)?.focus();
  }
  if (shown) {
    syncSlash(v, shown, cx);
    const s = v.slash.get(shown);
    if (s?.typed && !s.busy && now - s.readAt >= SLASH_READ) {
      s.busy = true;
      cx.spawn(async (cx) => {
        const before = JSON.stringify(s.rows);
        s.rows = await readSlash(shown, cx).catch(() => s.rows);
        Object.assign(s, { busy: false, readAt: Date.now() });
        if (JSON.stringify(s.rows) !== before) cx.notify();
      });
    }
  }
  // While the shown agent has work going in the background, its clocks count each second.
  const second = Math.floor(now / 1000);
  if (front && shown && second !== v.second && (v.feeds.get(shown)?.work?.size || v.feeds.get(shown)?.swarm)) {
    v.second = second;
    cx.notify();
  }
  // A swarm's messengers move on as their time comes (see swarmPhase).
  const fx = shown && v.feeds.get(shown)?.swarmFx;
  if (front && fx?.some((f) => swarmPhase(f, now) !== f.drawn)) cx.notify();
  // A message the agent holds shows as queued once its time comes (see outgoing).
  if (front && shown && (v.pending.get(shown) ?? []).some((m) => m.held && !m.heldShown && now - m.at >= HELD_AFTER)) cx.notify();
  // When each agent with messages to Antigravity on their way was last away from its prompt,
  // and one of the shown agent's shows as not sent once it is (see unsent).
  for (const [address, ms] of v.pending) {
    if (ms.some((m) => m.keep) && !AT_PROMPT.has(liveState(address))) for (const m of ms) m.busyAt = now;
  }
  if (front && shown && (v.pending.get(shown) ?? []).some((m) => !m.unsent && unsent(v, shown, m))) cx.notify();
  saveUnsent(v);
  shareAsking(v);
  shareOpen(v);
  shareModels(v);
  shareSwarming(v);
}

// Shares the agents with a swarm going (not done), for the bee on their tab in the sidebar.
// Writes only when that changes.
function shareSwarming(v) {
  const swarming = {};
  for (const [address, feed] of v.feeds) if (feed.swarm && !feed.swarm.done) swarming[address] = true;
  const key = (m) => Object.keys(m).sort().join(",");
  if (key(swarming) !== key(shared(SWARMING) ?? {})) setShared(SWARMING, swarming);
}

// Shares the model each agent runs and its reasoning effort, as its session says, else as its
// screen does until it has a reply that says (see kit.js MODEL and EFFORT), for the header.
// Writes only when that changes.
function shareModels(v) {
  const models = {}, efforts = {};
  for (const [address, feed] of v.feeds) {
    const { model, effort } = feed.model ? feed : feed.onScreen ?? {};
    if (model) models[address] = model;
    if (effort) efforts[address] = effort;
  }
  const key = (m) => JSON.stringify(Object.entries(m).sort());
  if (key(models) !== key(shared(MODEL) ?? {})) setShared(MODEL, models);
  if (key(efforts) !== key(shared(EFFORT) ?? {})) setShared(EFFORT, efforts);
}

// Shares the agents asking something they haven't reported to herdr (see kit.js ASKING), so
// the sidebar, the bell, the header and the footer show them waiting on you. Writes only
// when that changes.
function shareAsking(v) {
  const asking = {};
  // An answered prompt counts until the agent reports back, so nothing jumps in between.
  for (const a of chatAgents()) {
    if (!a.p.status && (v.screens.get(a.address)?.dialog || v.answered.has(a.address))) asking[a.address] = "needs";
  }
  const now = shared(ASKING) ?? {};
  const key = (m) => Object.keys(m).sort().join(",");
  if (key(asking) !== key(now)) setShared(ASKING, asking);
}

// Whether a screen shows the agent at its prompt: its message box open, nothing asked.
const promptOpen = (text) => !readDialog(text) && readInput(text) !== null;

// The agents herdr-core calls blocked, on a block that can be none (an Antigravity plan to
// approve), whose screen shows them at their prompt (see OPEN), shared so every part shows
// them idle.
function shareOpen(v) {
  const open = {};
  const ts = terminals();
  for (const a of chatAgents()) {
    const msg = ts.find((k) => k.address === a.address)?.report?.msg ?? "";
    if (a.p.status === "blocked" && KINDS[a.kind].openWhenBlocked?.test(msg) && v.screens.get(a.address)?.open) open[a.address] = true;
  }
  const key = (m) => Object.keys(m).sort().join(",");
  if (key(open) !== key(shared(OPEN) ?? {})) setShared(OPEN, open);
}

// Reads the screen of an agent that's starting or asking something, for its question.
function readScreen(v, address, cx) {
  const before = v.screens.get(address);
  v.screens.set(address, { ...before, reading: true });
  cx.spawn(async (cx) => {
    const r = await hc(["read", address, "--lines", "40"]).catch(() => ({ code: 1, stdout: "" }));
    const text = r.code === 0 ? r.stdout : "";
    const next = { dialog: readDialog(text), tail: screenTail(text), open: promptOpen(text), readAt: Date.now(), reading: false };
    v.screens.set(address, next);
    // A different prompt can be answered again. The answered one going (or the screen
    // blanking as the agent moves on) keeps its card until the agent reports back.
    if (next.dialog && v.answered.has(address) && promptKey(next.dialog) !== v.answered.get(address).key) {
      v.answered.delete(address);
      v.changed.delete(address);
    }
    const same = JSON.stringify(before?.dialog ?? null) === JSON.stringify(next.dialog) && before?.tail === next.tail;
    if (!same && chatTarget()?.address === address) cx.notify();
  });
}

// Reads the queue the agent lists above its input (Grok's, see readQueue). Folded there, its
// rows don't show: it's opened (Ctrl+;, its queue key), at most once every QUEUE_OPEN, and
// not while you scroll it (scrollQueue folds and opens it itself).
function readAgentQueue(v, address, cx) {
  const before = v.agentQueues.get(address);
  v.agentQueues.set(address, { count: 0, rows: [], openedAt: 0, ...before, reading: true });
  cx.spawn(async (cx) => {
    const r = await hc(["read", address]).catch(() => ({ code: 1, stdout: "" }));
    const q = (r.code === 0 ? readQueue(r.stdout) : null) ?? { count: 0, folded: false, rows: [] };
    const next = { ...q, readAt: Date.now(), reading: false, openedAt: before?.openedAt ?? 0 };
    if (q.folded && q.count && !v.queueScroll.has(address) && next.readAt - next.openedAt >= QUEUE_OPEN) {
      next.openedAt = next.readAt;
      lane(v, address, () => hc(["keys", address, "ctrl+;"])).catch(() => {});
    }
    v.agentQueues.set(address, next);
    const key = (x) => JSON.stringify([x?.count ?? 0, x?.rows ?? []]);
    if (key(before) !== key(next) && chatTarget()?.address === address) cx.notify();
  });
}

// Reads the status line of an agent at work, for whether it's compacting its context.
function readCompacting(v, address, kind, cx) {
  const before = v.compacting.get(address);
  v.compacting.set(address, { ...before, reading: true });
  cx.spawn(async (cx) => {
    const r = await hc(["read", address]).catch(() => ({ code: 1, stdout: "" }));
    const on = r.code === 0 && isCompacting(r.stdout, KINDS[kind].compacting);
    v.compacting.set(address, { on, readAt: Date.now(), reading: false });
    if (Boolean(before?.on) !== on && chatTarget()?.address === address) cx.notify();
  });
}

// Which prompt it is: its question and its options (not where its cursor is, which moves
// as it's answered).
const promptKey = (d) => JSON.stringify([d.question, d.options.map((o) => o.label)]);

// Answers the agent's prompt with option `to`: the arrow keys to it, then Enter, as you
// would in its terminal (Cancel presses Esc). Right before the keys go, the screen is read
// again: a different prompt sends nothing, and the card shows what's there now; the keys
// start from where its cursor is then. Each prompt is answered once; its card then waits,
// answered, for the agent to report back. A free-text option is only moved to: the composer
// then types your answer into its field.
function answer(v, address, dialog, to, cx) {
  if (v.answering.has(address) || v.answered.get(address)?.key === promptKey(dialog)) return;
  v.answering.add(address);
  cx.notify();
  cx.spawn(async (cx) => {
    const r = await hc(["read", address, "--lines", "40"]).catch(() => ({ code: 1, stdout: "" }));
    const text = r.code === 0 ? r.stdout : "";
    const now = readDialog(text);
    if (!now || promptKey(now) !== promptKey(dialog)) {
      v.screens.set(address, { dialog: now, tail: screenTail(text), open: promptOpen(text), readAt: Date.now(), reading: false });
      v.changed.add(address);
    } else {
      const keys = to === "esc" ? ["esc"] : answerKeys(now, to);
      await hc(["keys", address, ...keys]).catch(() => {});
      v.changed.delete(address);
      if (to !== "esc" && dialog.options[to].free) {
        v.freeText.add(address);
        v.inputs.get(address)?.focus();
      } else {
        v.answered.set(address, { key: promptKey(dialog), dialog, at: Date.now() });
      }
    }
    v.answering.delete(address);
    cx.notify();
  });
}

// Keeps a question that's counting down to going on without you ("any key to stay"): F12,
// a key Claude Code takes as you being there and never types into a field.
function stay(v, address, cx) {
  if (v.answering.has(address)) return;
  v.answering.add(address);
  cx.notify();
  cx.spawn(async (cx) => {
    await hc(["keys", address, "f12"]).catch(() => {});
    v.answering.delete(address);
    cx.notify();
  });
}

// Presses keys in the agent's terminal for a question the chat can't read as a menu.
function press(v, address, keys, cx) {
  if (v.answering.has(address)) return;
  v.answering.add(address);
  cx.spawn(async (cx) => {
    await hc(["keys", address, ...keys]).catch(() => {});
    v.screens.delete(address);
    v.answering.delete(address);
    cx.notify();
  });
}

// Finds the agent's session file now and then, and reads what's new in it. Redraws only
// when the agent it read is the one shown.
function refresh(v, feed, address, cx) {
  Object.assign(feed, { reading: true, readStart: Date.now() });
  cx.spawn(async (cx) => {
    let changed = !feed.loaded;
    try {
      if (!feed.path || Date.now() - feed.foundAt > REFIND) {
        const info = JSON.parse((await hc(["get", address, "--json"])).stdout);
        let path = await KINDS[feed.kind].find(info).catch(() => null);
        // An agent moved to another folder (see move) goes on in its conversation, though its
        // CLI may not say so yet: Antigravity names its conversation only from your first
        // message there.
        if (feed.moved) { if (path) feed.moved = false; else path = feed.path; }
        // After /new or /clear, the old session until the new one shows (see startFresh).
        if (feed.stale && path === feed.stale && Date.now() - feed.freshAt < FRESH_WAIT) path = null;
        // A restarted agent (resumed, or moved) is read again, for what went with its last
        // process: in the same conversation, what the chat shows stays till that's done.
        const startedAt = (await KINDS[feed.kind].started?.(info).catch(() => 0)) ?? 0;
        if (path !== feed.path || startedAt !== feed.startedAt) {
          const fresh = Object.assign(newFeed(feed.kind), { path, startedAt, moved: feed.moved });
          if (path && path === feed.path && feed.loaded) {
            await read(fresh);
            fresh.loaded = true;
          }
          Object.assign(feed, fresh, { reading: true, readStart: feed.readStart });
          changed = true;
        }
        feed.foundAt = Date.now();
      }
      if (feed.path && (await read(feed))) changed = true;
      const working = liveWork(feed).filter((w) => w.type === "subagent");
      const subagents = KINDS[feed.kind].subagents;
      if (subagents && feed.path && working.length && Date.now() - feed.agentsAt >= SUBAGENTS) {
        const found = await subagents(feed.path, working).catch(() => null);
        for (const [id, info] of found ?? []) feed.agents.set(id, info);
        feed.agentsAt = Date.now();
        changed = true;
      }
      // Its swarm, where it leads one or works in one (Antigravity's, see swarmPanel).
      const swarm = KINDS[feed.kind].swarm;
      if (swarm && feed.path && Date.now() - feed.swarmAt >= SWARM_READ) {
        const s = await swarm(feed).catch((err) => { console.log(`whitby chat: swarm: ${err}`); return feed.swarm; });
        feed.swarmAt = Date.now();
        const key = JSON.stringify(s);
        if (key !== feed.swarmKey) {
          swarmFx(feed, s);
          Object.assign(feed, { swarm: s, swarmKey: key });
          changed = true;
        }
      }
      const effort = KINDS[feed.kind].effort;
      if (effort && feed.path && Date.now() - feed.effortAt >= EFFORT_READ) {
        feed.effort = await effort(feed.path).catch(() => feed.effort);
        feed.effortAt = Date.now();
      }
      // Until its session file names them, the model and effort its screen shows (all along,
      // for one whose session doesn't name its model). Codex names them once a turn: a turn
      // longer than the part of the file the chat reads (TAIL) leaves them out.
      const { screenModel, modelOnScreen } = KINDS[feed.kind];
      if (screenModel && (modelOnScreen || !feed.model) && Date.now() - feed.screenAt >= MODEL_READ) {
        const r = await hc(["read", address]).catch(() => null);
        feed.onScreen = (r?.stdout && screenModel(r.stdout)) || feed.onScreen;
        feed.screenAt = Date.now();
      }
    } catch (err) {
      console.log(`whitby chat: ${address}: ${err}`);
    }
    Object.assign(feed, { reading: false, loaded: true, readAt: Date.now() });
    if (changed && chatTarget()?.address === address) cx.notify();
  });
}

async function read(feed) {
  // An agent whose session isn't a file of lines reads it its own way (Antigravity's).
  const own = KINDS[feed.kind].read;
  if (own) {
    const changed = await own(feed);
    if (feed.items.length > KEEP) { feed.items = feed.items.slice(-KEEP); feed.cut = true; }
    return changed;
  }
  const size = Number((await exec("stat", ["-f", "%z", feed.path]).catch(() => ({ stdout: "" }))).stdout.trim());
  if (!Number.isFinite(size) || size === feed.offset) return false;
  if (size < feed.offset) Object.assign(feed, { offset: 0, items: [], tools: new Map(), work: new Map() });
  let start = feed.offset;
  const first = start === 0 && size > TAIL;
  if (first) { start = size - TAIL; feed.cut = true; }
  let text = (await exec("tail", ["-c", `+${start + 1}`, feed.path])).stdout;
  let skipped = 0;
  // Read from the middle of a long session: the first line is a piece of one.
  if (first) {
    const nl = text.indexOf("\n");
    skipped = bytes(text.slice(0, nl + 1));
    text = text.slice(nl + 1);
  }
  const end = text.lastIndexOf("\n");
  if (end < 0) { feed.offset = start + skipped; return false; }
  const body = text.slice(0, end + 1);
  feed.offset = start + skipped + bytes(body);
  const { parse, wanted } = KINDS[feed.kind];
  for (const line of body.split("\n")) {
    // Lines the chat never shows (Claude's API request copies, Codex's token counts) are
    // skipped before they're parsed: most of a session's bytes.
    if (!line.startsWith("{") || !wanted(line)) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    try { parse(e, feed); } catch (err) { console.log(`whitby chat: ${feed.kind} line: ${err}`); }
  }
  if (feed.items.length > KEEP) { feed.items = feed.items.slice(-KEEP); feed.cut = true; }
  return true;
}

// The composer's text, one per agent. Enter sends, Shift+Enter starts a new line. The
// textarea puts Enter's newline in before it says "submit", so that newline is dropped.
// Its placeholder is drawn by composerArea, in Whitby's placeholder grey.
function composer(v, address) {
  const st = TextareaState.new({});
  st.set_auto_grow(1, 8);
  st.on("change", (_e, cx) => {
    const before = v.typed.get(address) ?? "";
    v.typed.set(address, st.value());
    if (v.dictating.has(address) && SAY_SEND.test(st.value())) saidSend(v, address, cx);
    // An edit to a message ↑ put back: the arrows move in your text again.
    if (v.recall.has(address) && v.recall.get(address).text !== st.value()) {
      v.recall.delete(address);
      cx.notify();
    }
    syncSlash(v, address, cx);
    if (Boolean(before.trim()) !== Boolean(st.value().trim()) || Boolean(commandPart(before)) !== Boolean(commandPart(st.value()))) cx.notify();
  });
  st.on("submit", (e, cx) => {
    if (e.shift) return;
    const text = st.value().replace(/\n$/, "");
    if (!runSlash(v, address, text, cx)) send(v, address, text, cx);
  });
  st.on("focus", () => v.typing.add(address));
  st.on("blur", (_e, cx) => {
    v.typing.delete(address);
    if (v.dictating.delete(address)) cx.notify();
  });
  v.inputs.set(address, st);
  return st;
}

// Puts text in a reply box with the cursor after it, where typing goes on (set_value
// alone leaves the cursor at the start).
function setText(st, text) {
  st.set_value(text);
  st.set_selected_range({ start: text.length, end: text.length });
}

// The messages you sent the agent, oldest first: its conversation's messages from you,
// then the ones it hasn't taken in yet (sent, or queued). Not commands, which the chat
// shows as notes, nor messages from other agents.
function sentMessages(v, address) {
  const texts = [
    ...(v.feeds.get(address)?.items ?? []).filter((it) => it.kind === "user").map((it) => it.text),
    ...(v.pending.get(address) ?? []).map((m) => m.text),
    ...(v.queue.get(address) ?? []).map((m) => m.text),
  ].map((s) => s.trim()).filter((s) => s && !COMMAND.test(s) && !s.startsWith("<hc from="));
  return texts.filter((s, i) => s !== texts[i - 1]);
}

// Whether ↑ and ↓ go through the messages you sent: while the reply box is empty, or holds
// one they put back, unchanged; not while the slash menu shows.
function recalling(v, address) {
  const typed = v.typed.get(address) ?? "";
  return !slashShown(v, address) && (!typed.trim() || v.recall.get(address)?.text === typed);
}

// ↑: the message before the one in the reply box (from an empty box, the last you sent);
// ↓: the one after, and past the last, an empty box. The cursor goes after the text.
function recall(v, address, key, cx) {
  const st = v.inputs.get(address);
  if (!st || !recalling(v, address)) return;
  const sent = sentMessages(v, address);
  const shown = v.recall.get(address)?.text === v.typed.get(address) ? v.recall.get(address) : null;
  const at = shown?.at ?? sent.length;
  const to = key === "up" ? Math.max(0, at - 1) : at + 1;
  if (!sent.length || to === at || (key === "down" && !shown)) return;
  const text = sent[to] ?? "";
  if (text) v.recall.set(address, { at: to, text });
  else v.recall.delete(address);
  setText(st, text);
  v.typed.set(address, text);
  syncSlash(v, address, cx);
  cx.notify();
}

// A key typed in the chat while something else in it has the keyboard (a reply you clicked
// to select from, say): it goes into the reply box, which takes the keyboard, as in Codex.
function typeIntoComposer(v, address, e, cx) {
  const m = e.modifiers ?? {};
  if (v.typing.has(address) || !e.key_char || m.control || m.alt || m.platform || m.function) return;
  const st = v.inputs.get(address);
  if (!st) return;
  cx.stop_propagation();
  st.focus();
  setText(st, st.value() + e.key_char);
}

// Its status as herdr-core reports it, and as Whitby takes it (see seenStatus).
const rawState = (address) => terminals().find((k) => k.address === address)?.status;
const liveState = (address) => seenStatus(rawState(address), address);

// Whether the composer answers the agent's question rather than messaging it: you picked a
// free-text option, or the agent is blocked on a question that isn't a menu.
function answeringByText(v, address) {
  if (v.freeText.has(address)) return true;
  const sc = v.screens.get(address);
  return liveState(address) === "blocked" && Boolean(sc?.readAt) && !sc.dialog;
}

// /new or /clear starts the agent on a new conversation: the chat clears at once, and looks
// for the new session every refresh (not every REFIND) until it's there. While the agent
// still has the old one, the old one isn't read again; after FRESH_WAIT it is (the command
// didn't take).
const FRESH = /^\/(new|clear)$/;
const FRESH_WAIT = 15_000;
function startFresh(v, address, command) {
  const feed = v.feeds.get(address);
  if (!feed || !FRESH.test(command)) return;
  Object.assign(feed, newFeed(feed.kind), { loaded: true, stale: feed.path, freshAt: Date.now() });
}

// A message joins the agent's queue and goes as soon as the agent is ready (see flush): at
// once when it's at its prompt or at work, else once it has started or you've answered
// what it asks. Until then it shows, faded, as queued (see outgoing).
function send(v, address, text, cx) {
  text = text.trim();
  if (!text) return;
  v.inputs.get(address)?.set_value("");
  v.typed.set(address, "");
  // An answer to the agent's question, typed into its field (a free-text option, or a
  // question that isn't a menu): straight in, since the agent is waiting on exactly that.
  if (answeringByText(v, address)) {
    v.freeText.delete(address);
    v.screens.delete(address);
    cx.spawn(async (cx) => {
      await hc(["send", "--force", address, text]).catch(() => {});
      cx.notify();
    });
    cx.notify();
    return;
  }
  startFresh(v, address, text);
  const q = v.queue.get(address) ?? [];
  q.push({ text, at: Date.now(), tries: 0, keep: Boolean(KINDS[v.feeds.get(address)?.kind]?.keepUnsent) });
  v.queue.set(address, q);
  v.lift = 0;
  flush(v, address, cx);
  cx.notify();
}

// A slash command, with or without words after it; not a path (/Users/...).
const COMMAND = /^\/[A-Za-z][\w:-]*(\s|$)/;

// Types the queued messages into the agent's terminal, oldest first, as if you had, while
// it's ready (READY): never into one of its dialogs. `hc send --if` (idle or working only)
// refuses if its state changed on the way; the message then waits for the next try, three
// at most, and after the third it's back in the reply box (or, to an agent that keeps what
// it hasn't taken, stays in the chat as not sent: see unsent). One that went in while the
// agent was at work (as hc says) is one it may hold until it's ready for it (see outgoing).
function flush(v, address, cx) {
  const q = v.queue.get(address);
  if (!q?.length || v.flushing.has(address) || !READY.has(liveState(address))) return;
  v.flushing.add(address);
  cx.spawn(async (cx) => {
    while (q.length) {
      const state = liveState(address);
      if (!READY.has(state)) break;
      const m = q[0];
      let r = await lane(v, address, async () => {
        if (!(await closePanel(v, address, cx))) return { code: 1, stderr: `${KINDS[v.feeds.get(address).kind].name} has a panel open that didn't close: close it, then send again`, stdout: "" };
        await clearCommand(v, address);
        await takeDraft(v, address, m.text);
        // One herdr-core calls blocked while it's at its prompt (see OPEN) is typed into
        // regardless, once its screen still shows it there.
        if (rawState(address) === "blocked") {
          const sc = await hc(["read", address]).catch(() => null);
          if (sc?.code !== 0 || !promptOpen(sc.stdout)) return { code: 1, stderr: `${KINDS[v.feeds.get(address).kind].name} is asking something`, stdout: "" };
          return hc(["send", "--force", address, m.text]);
        }
        return hc(["send", ...(state === "idle" || state === "working" ? ["--if", state] : []), address, m.text]);
      }).catch((err) => ({ code: 1, stderr: String(err), stdout: "" }));
      // hc says whether the agent started work within a few seconds of the message. One sent
      // while it wasn't at work, that it didn't start on and isn't at work on now, never
      // reached it: Antigravity with its shortcuts (?) open over its input takes the paste
      // and the Enter and does nothing. It's tried again, as one hc couldn't send is: a
      // panel is closed first (see closePanel). Only where the chat clears the agent's input
      // before a message (see takeDraft), so any of it left there doesn't go in twice.
      if (r.code === 0 && state !== "working" && !COMMAND.test(m.text) && KINDS[v.feeds.get(address)?.kind]?.emptyHint && rawState(address) !== "working") {
        let started = null;
        try { started = JSON.parse(r.stdout).started ?? null; } catch {}
        if (started === false) r = { code: 1, stderr: `${KINDS[v.feeds.get(address).kind].name} didn't take the message`, stdout: "" };
      }
      if (r.code !== 0 && ++m.tries < 3) break;
      q.shift();
      if (r.code !== 0) {
        notify({ title: "Couldn't send the message", body: (r.stderr || r.stdout).trim().split("\n").pop() || `hc send exited ${r.code}`, level: "error" });
        if (m.keep) {
          v.pending.set(address, [...(v.pending.get(address) ?? []), { text: m.text, at: m.at, keep: true, failed: true }]);
          continue;
        }
        const st = v.inputs.get(address);
        if (st && !st.value()) { setText(st, m.text); v.typed.set(address, m.text); }
        continue;
      }
      // A command (/new, /model opus) never shows in the session as a message from you: the
      // agent files it as the command it ran (/new as /clear), drawn as a note. So it isn't
      // kept on screen waiting for it (see outgoing).
      if (!COMMAND.test(m.text)) {
        let took = state;
        try { took = JSON.parse(r.stdout).status ?? state; } catch {}
        const sent = v.pending.get(address) ?? [];
        sent.push({ text: m.text, at: Date.now(), held: took === "working", keep: m.keep });
        v.pending.set(address, sent);
      }
      v.sent.set(address, [...(v.sent.get(address) ?? []), m.text].slice(-SENT_KEPT));
    }
    v.flushing.delete(address);
    cx.notify();
  });
}

// Stop: the agent's stop key. Codex keeps nothing of the message it was on: it goes straight
// back in the reply box. Claude Code stopped before it answers takes your message back into
// its input, and an agent stopped while it holds messages you sent it at work (Claude Code,
// Antigravity) puts those there, unsent: where the next message would be typed after them.
// So once your messages show there (a moment after the stop), they're cleared from the
// agent's input (ctrl+u takes a line's text, then its line break) and put back in the reply
// box.
function stop(v, address, kind, cx) {
  cx.spawn(async (cx) => {
    const held = (v.pending.get(address) ?? []).some((m) => m.held);
    await hc(["interrupt", address]).catch(() => {});
    const sent = v.sent.get(address) ?? [];
    if (!sent.length) return;
    const k = KINDS[kind] ?? {};
    if (k.dropsOnStop && !held) {
      giveBack(v, address, sent.slice(-1));
      cx.notify();
      return;
    }
    if (!k.restoresOnStop && !held) return;
    const flat = (x) => x.replace(/\s+/g, "");
    for (let i = 0; i < 10; i++) {
      await cx.sleep(150);
      const r = await hc(["read", address]).catch(() => null);
      const input = r?.code === 0 ? readInput(r.stdout) : null;
      if (!input?.join("").trim()) continue;
      // Yours in it, in its order.
      const there = flat(input.join(""));
      const back = sent.map((text) => ({ text, at: there.indexOf(flat(text).slice(0, 40)) }))
        .filter((x) => x.at >= 0).sort((a, b) => a.at - b.at).map((x) => x.text);
      if (!back.length) return;
      await lane(v, address, () => hc(["keys", address, ...Array(input.length * 2).fill("ctrl+u")])).catch(() => {});
      giveBack(v, address, back);
      cx.notify();
      return;
    }
    // Nothing came back in its input: one that keeps nothing of the message it was on
    // gives that back still.
    if (k.dropsOnStop) {
      giveBack(v, address, sent.slice(-1));
      cx.notify();
    }
  });
}

// Stopped messages back in the reply box, anything typed there since after them. They're no
// longer on their way.
function giveBack(v, address, texts) {
  v.sent.delete(address);
  v.pending.set(address, (v.pending.get(address) ?? []).filter((m) => !texts.includes(m.text)));
  const st = v.inputs.get(address);
  if (!st) return;
  const text = texts.join("\n");
  setText(st, st.value().trim() ? `${text}\n${st.value()}` : text);
  v.typed.set(address, st.value());
}

// "Send now" on a message the agent holds while it works: its own key for that (Claude Code's
// ctrl+enter), which takes all it holds in at once.
function sendNow(v, address, kind, cx) {
  const k = KINDS[kind];
  if (!k.sendNow) return;
  for (const x of v.pending.get(address) ?? []) x.nudged = true;
  cx.spawn(async (cx) => {
    await lane(v, address, async () => {
      if (!(await closePanel(v, address, cx))) return;
      await clearCommand(v, address);
      await hc(["keys", address, ...k.sendNow]);
    }).catch((err) => console.log(`whitby chat: ${address}: ${err}`));
    cx.notify();
  });
  cx.notify();
}

// Send now on a row of Grok's queue, as in its queue pane: ↑ from its empty input picks the
// last row, ↑ again the one above; Ctrl+Enter then stops its turn and runs that message
// next, the rest staying queued. Then ↓ past the last row, back to its input. With the
// keyboard on its conversation (as it leaves it once its queue empties), its footer says
// "Space:prompt": Space first takes it back to its input. The screen is read after each
// key: a row that isn't there any more sends nothing.
function pushQueued(v, address, row, cx) {
  if (v.pushing.has(address)) return;
  v.pushing.set(address, row.n);
  cx.notify();
  cx.spawn(async (cx) => {
    const { look, picked, toInput } = queuePane(address, cx);
    // The picked row is cut shorter (its buttons take the room): the same row starts alike.
    const same = (a, b) => {
      const [x, y] = [a, b].map((s) => s.replace(/…$/, ""));
      const n = Math.min(x.length, y.length, 40);
      return n > 0 && x.slice(0, n) === y.slice(0, n);
    };
    await lane(v, address, async () => {
      await clearCommand(v, address);
      let q = await look();
      if (await toInput()) q = await look();
      if (!picked(q)) {
        await hc(["keys", address, "up"]);
        q = await look();
      }
      for (let i = 0; i < q.count && picked(q) && picked(q).n !== row.n; i++) {
        await hc(["keys", address, picked(q).n > row.n ? "up" : "down"]);
        q = await look();
      }
      const at = picked(q);
      if (at && at.n === row.n && same(at.text, row.text)) {
        await hc(["keys", address, "ctrl+enter"]);
        // Until Grok has taken it: its row gone, or another message in its place.
        for (let i = 0; i < 10; i++) {
          q = await look();
          const now = picked(q);
          if (!now || now.n !== row.n || !same(now.text, row.text)) break;
        }
      }
      for (let i = 0; i <= q.count && picked(q); i++) {
        await hc(["keys", address, "down"]);
        q = await look();
      }
      await toInput();
    }).catch((err) => console.log(`whitby chat: ${address}: ${err}`));
    v.pushing.delete(address);
    const q = v.agentQueues.get(address);
    if (q) q.readAt = 0;
    cx.notify();
  });
}

// Grok's queue pane, worked from its screen: look() reads its queue again (a moment after the
// last key, for it to land), picked(q) is the row picked in its pane, and toInput() takes the
// keyboard from its conversation back to its input (Space, while its footer says
// "Space:prompt", as it does once its queue empties or folds).
function queuePane(address, cx) {
  let screen = "";
  return {
    async look() {
      await cx.sleep(60);
      const r = await hc(["read", address]).catch(() => ({ code: 1, stdout: "" }));
      screen = r.code === 0 ? r.stdout : "";
      return readQueue(screen) ?? { count: 0, rows: [] };
    },
    picked: (q) => q.rows.find((r) => r.picked),
    async toInput() {
      const foot = screen.split("\n").filter((l) => l.trim() && !l.startsWith("[hc]")).pop() ?? "";
      if (!/\bSpace:prompt\b/.test(foot)) return false;
      await hc(["keys", address, "space"]);
      return true;
    },
  };
}

// Scrolling Grok's queue, which lists three of its messages at a time (see readQueue): the
// wheel on the chat's list moves Grok's, a row a step, as ↑ and ↓ do in its queue pane (which
// keeps the picked row in the middle of the three). ↑ from its empty input picks the last
// row. The keys wait their turn in its lane, and hold it while you scroll. QUEUE_HOLD after
// your last step the keyboard goes back to its input, the list left where you scrolled it:
// Esc (which folds the queue, the keyboard on its conversation), Ctrl+; (opens it again),
// then Space; ↓ out of the list would scroll it back down. Till then, a message typed into
// Grok from elsewhere lands in its queue pane, not its input.
function scrollQueue(v, address, steps, cx) {
  const going = v.queueScroll.get(address);
  if (going) return void Object.assign(going, { steps: going.steps + steps, at: Date.now() });
  const s = { steps, at: Date.now() };
  v.queueScroll.set(address, s);
  cx.spawn(async (cx) => {
    const { look, picked, toInput } = queuePane(address, cx);
    const top = (q) => q.rows[0]?.n ?? 1;
    await lane(v, address, async () => {
      await clearCommand(v, address);
      let q = await look();
      while (s.steps || Date.now() - s.at < QUEUE_HOLD) {
        if (!s.steps) { await cx.sleep(100); continue; }
        const want = Math.max(1, Math.min(q.count - q.rows.length + 1, top(q) + s.steps));
        s.steps = 0;
        if (q.folded || want === top(q)) continue;
        if (!picked(q)) {
          if (await toInput()) q = await look();
          await hc(["keys", address, "up"]);
          q = await look();
        }
        for (let i = 0; i <= q.count && picked(q) && top(q) !== want; i++) {
          const up = top(q) > want;
          // ↑ on its top row goes on into its history, ↓ on its last back to its input.
          if (picked(q).n === (up ? 1 : q.count)) break;
          await hc(["keys", address, up ? "up" : "down"]);
          q = await look();
        }
        v.agentQueues.set(address, { ...v.agentQueues.get(address), ...q, readAt: Date.now() });
        cx.notify();
      }
      if (picked(q)) {
        await hc(["keys", address, "esc"]);
        q = await look();
        if (q.folded) {
          await hc(["keys", address, "ctrl+;"]);
          q = await look();
        }
      }
      await toInput();
    }).catch((err) => console.log(`whitby chat: ${address}: ${err}`));
    v.queueScroll.delete(address);
    const q = v.agentQueues.get(address);
    if (q) q.readAt = 0;
    cx.notify();
  });
}

// The agent's input takes one thing at a time: a command's keys, its menu's moves, a message.
function lane(v, address, job) {
  const next = (v.lanes.get(address) ?? Promise.resolve()).then(job);
  v.lanes.set(address, next.catch(() => {}));
  return next;
}

// ---------------------------------------------------------------------------------------
// The agent's slash-command menu. While what you type is a command (a "/" and a name, no
// space yet) and the agent is at its prompt or at work, it goes into the agent's input as
// well, and the menu the agent draws there is read off its screen (readPalette): so the chat
// lists and matches commands, skills and all, as the agent's terminal does. ↑ and ↓ move the
// agent's pick, Tab or a click takes a name into the reply box, and Enter runs the pick there,
// as Enter does in the terminal. hc types letters, digits, "-", "." and "/": a command with
// another character goes in up to it, and Enter then sends what you typed, whole. The agent's
// input is cleared (ctrl+u) when what you type stops being a command, and before a message.

// What of the reply box goes into the agent's input: a command being typed, up to a
// character hc can't type. Enter's newline, put in before it submits, doesn't count.
function commandPart(text) {
  const t = (text ?? "").replace(/\n$/, "");
  return /^\/\S*$/.test(t) ? t.match(/^[A-Za-z0-9\-./]*/)[0] : "";
}

function slashOf(v, address) {
  let s = v.slash.get(address);
  if (!s) v.slash.set(address, (s = { typed: "", rows: [], busy: false, readAt: 0 }));
  return s;
}

// Whether the agent's input is the chat's to type into: the agent at its prompt or at work
// (not still starting), nothing asked.
function slashReady(v, address) {
  const state = liveState(address);
  if (!READY.has(state) || v.freeText.has(address) || v.screens.get(address)?.dialog) return false;
  return state !== "working" || Boolean(v.feeds.get(address)?.items.some((it) => it.kind === "user"));
}

// Clears a command the chat typed into the agent's input. Run in the agent's lane.
async function clearCommand(v, address) {
  const s = v.slash.get(address);
  if (!s?.typed) return;
  await hc(["keys", address, "ctrl+u"]).catch(() => {});
  Object.assign(s, { typed: "", rows: [] });
}

// Closes a panel the agent has open under its input (Antigravity's /mcp or /model: see
// KINDS' panel), which takes what the chat types into it: Esc, and again while a panel still
// shows once its screen has changed (the first can just back out of a row's actions), three
// at most. Esc goes in only while one shows: at the agent's prompt it can stop its turn.
// Whether none is open now. Run in the agent's lane.
async function closePanel(v, address, cx) {
  const keys = KINDS[v.feeds.get(address)?.kind]?.panel;
  if (!keys) return true;
  const look = async () => {
    const r = await hc(["read", address]).catch(() => null);
    return r?.code === 0 ? readPanel(r.stdout, keys) : null;
  };
  let panel = await look();
  for (let i = 0; panel && i < 3; i++) {
    const was = panel;
    await hc(["keys", address, "esc"]).catch(() => {});
    for (let j = 0; j < 20 && (panel = await look()) === was; j++) await cx.sleep(50);
  }
  return !panel;
}

// Text in the agent's input the chat didn't type (a paste that reached its terminal while
// that had the keyboard, hidden under the chat) is a person's draft to hc: it holds a
// message until a minute after that person's last key, longer than Herdr lets a mod's call
// run (the call fails, and is tried again), then types the message after it. So it's taken
// out first (ctrl+u takes a line's text, then its line break, as in stop), and put in the
// reply box unless it's part of the message. hc takes text typed into one of the agent's
// panels (a search in /mcp) for a draft as well, with nothing in its input to show for it:
// one ctrl+u there, on the empty input, tells hc the draft is cleared. Run in the agent's
// lane, after clearCommand.
async function takeDraft(v, address, text) {
  const hint = KINDS[v.feeds.get(address)?.kind]?.emptyHint;
  if (!hint) return;
  const r = await hc(["read", address]).catch(() => null);
  const input = r?.code === 0 ? readInput(r.stdout) : null;
  if (!input) return;
  if (!input.join("").trim() || (input.length === 1 && hint.test(input[0].trim()))) {
    await hc(["keys", address, "ctrl+u"]).catch(() => {});
    return;
  }
  await hc(["keys", address, ...Array(input.length * 2).fill("ctrl+u")]).catch(() => {});
  const draft = input.join("\n").trim(), flat = (x) => x.replace(/\s+/g, "");
  const st = v.inputs.get(address);
  if (!st || flat(text).includes(flat(draft))) return;
  setText(st, st.value().trim() ? `${draft}\n${st.value()}` : draft);
  v.typed.set(address, st.value());
}

// Only the screen: the menu is on it, and a read with history above it (--lines) can be
// seconds behind for an agent; the screen alone is current within milliseconds.
async function readSlash(address, cx) {
  await cx.sleep(30);
  const r = await hc(["read", address]);
  return r.code === 0 ? readPalette(r.stdout) : [];
}

// Brings the agent's input to the command being typed, then reads its menu; and again if
// what you typed moved on meanwhile.
function syncSlash(v, address, cx) {
  const s = slashOf(v, address);
  if (s.busy || !slashReady(v, address)) return;
  const want = commandPart(v.typed.get(address));
  if (want === s.typed) return;
  s.busy = true;
  cx.spawn(async (cx) => {
    try {
      await lane(v, address, async () => {
        s.typed = want;
        if (await closePanel(v, address, cx)) await hc(["keys", address, "ctrl+u", ...want]);
      });
      s.rows = want ? await readSlash(address, cx) : [];
    } catch (err) {
      console.log(`whitby chat: ${address}: ${err}`);
    }
    Object.assign(s, { busy: false, readAt: Date.now() });
    cx.notify();
    syncSlash(v, address, cx);
  });
}

// Whether the menu shows: the agent's, for what's in the reply box now.
function slashShown(v, address) {
  const s = v.slash.get(address);
  return Boolean(s?.rows.length && s.typed && s.typed === commandPart(v.typed.get(address)) && slashReady(v, address));
}

// ↑ or ↓: moves the agent's pick, and reads its menu again.
function moveSlash(v, address, key, cx) {
  if (!slashShown(v, address)) return;
  const s = v.slash.get(address);
  cx.spawn(async (cx) => {
    try {
      await lane(v, address, () => hc(["keys", address, key]));
      s.rows = await readSlash(address, cx);
      s.readAt = Date.now();
    } catch {}
    cx.notify();
  });
}

// Tab or a click: the name into the reply box, a space after it for what follows.
function takeSlash(v, address, name, cx) {
  const st = v.inputs.get(address);
  if (!st || !name || name.endsWith("…")) return;
  st.focus();
  setText(st, `${name} `);
  v.typed.set(address, `${name} `);
  syncSlash(v, address, cx);
  cx.notify();
}

// Enter with the menu showing what you typed: runs the agent's pick, as Enter in its terminal.
function runSlash(v, address, text, cx) {
  if (!slashShown(v, address) || v.slash.get(address).typed !== text.trim()) return false;
  const s = v.slash.get(address);
  startFresh(v, address, s.rows.find((r) => r.picked)?.name ?? s.typed);
  Object.assign(s, { typed: "", rows: [] });
  v.inputs.get(address)?.set_value("");
  v.typed.set(address, "");
  v.lift = 0;
  cx.spawn(async (cx) => {
    await lane(v, address, () => hc(["keys", address, "enter"])).catch(() => {});
    cx.notify();
  });
  cx.notify();
  return true;
}

// The menu, above the reply box: each command and what it does, the agent's pick marked.
function slashMenu(v, t, address) {
  if (!slashShown(v, address)) return null;
  return v_flex().id(`slash-menu-${address}`).w_full().p(4).rounded(RADIUS).bg(t.front).border(1).border_color(t.border)
    .children(v.slash.get(address).rows.slice(0, 8).map((r, i) => h_flex().id(`slash-${address}-${i}`).h(28).px(8).gap(12).items_center().rounded(RADIUS)
      .when(r.picked, (el) => el.bg(t.selected))
      .when(!r.cut, (el) => el.cursor_pointer().hover((st) => st.bg(r.picked ? t.selected : t.hover)).on_click((_e, cx) => takeSlash(v, address, r.name, cx)))
      .child(div().flex_none().max_w(280).truncate().font_family(MONO).text_size(12.5).text_color(t.foreground).child(r.name))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(r.about))));
}

// ---------------------------------------------------------------------------------------
// Drawing

const pad = (n) => String(n).padStart(2, "0");
function clock(d) {
  const h = d.getHours() % 12 || 12;
  return `${h}:${pad(d.getMinutes())} ${d.getHours() < 12 ? "AM" : "PM"}`;
}
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// The time line over a run of messages, as Grok Bot draws it: "Today 1:47 PM".
function stampText(ms) {
  const d = new Date(ms), now = new Date();
  const days = Math.round((new Date(now.toDateString()) - new Date(d.toDateString())) / 86400000);
  const day = days === 0 ? "Today" : days === 1 ? "Yesterday" : days < 7 ? DAYS[d.getDay()] : `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return `${day} ${clock(d)}`;
}

const firstLine = (s) => (s ?? "").split("\n").find((l) => l.trim())?.trim() ?? "";
const tidy = (s) => firstLine(s).split(home() + "/").join("~/");
const bubble = (t) => (t.dark ? "#363c46" : "#f8f8f9");

function stamp(t, ms, i) {
  return h_flex().id(`stamp-${i}`).w_full().justify_center().pt(6).pb(2).text_size(11).text_color(t.muted).child(stampText(ms));
}

// Text the chat draws itself (your messages, questions, notes), with what's in it picked
// out: web addresses and known link words (LINKS) as links, only as wide as their words, the
// address on hover and opened on a click; paths as inline code, as a backticked path is in a
// reply. Laid out a word at a time so it still wraps as text does. Text with neither stays
// one plain element.
const URL = /^https?:\/\/\S+$/;
const PATH = /^(~|\.{1,2})?\/[^\s/]/;
const TRAIL = /[.,;:!?)\]"'’”]+$/;
const PICK = /https?:\/\/|(^|\s)(~|\.{1,2})?\/[^\s/]/;

function link(t, id, label, url, o) {
  return div().id(`${id}-tip`).flex_none().tooltip(url)
    .child(div().id(id).text_color(o.link ?? t.link).cursor_pointer().when(Boolean(o.underline), (el) => el.underline())
      .hover((s) => s.underline()).on_click(() => exec("open", [url])).child(label));
}

// A link clicked in an agent's words. Herdr opens only a web address there; a file the agent
// links ("[Findings](/…/1-review.md)", "src/a.ts:12", "file:///…") opens as a terminal's
// link does: with its app, a line number after it dropped, a relative path from the agent's
// folder. Other addresses open nothing.
function openLink(url) {
  if (URL.test(url)) return void exec("open", [url]).catch(() => {});
  if (/^[a-z][\w+.-]+:(?!\d)/i.test(url) && !/^file:/i.test(url)) return;
  let path = url;
  if (/^file:/i.test(url)) {
    try { path = decodeURIComponent(url.replace(/^file:(\/\/[^/]*)?/i, "")); } catch { return; }
  }
  path = path.replace(/#.*$/, "").replace(/(:\d+){1,2}$/, "");
  if (path.startsWith("~/")) path = home() + path.slice(1);
  else if (!path.startsWith("/")) path = `${chatTarget()?.cwd ?? home()}/${path}`;
  exec("open", [path]).catch(() => {});
}

function word(t, id, w, o) {
  const trail = w.match(TRAIL)?.[0] ?? "";
  const core = trail ? w.slice(0, -trail.length) : w;
  const el = URL.test(core) ? link(t, id, core, core, o)
    : PATH.test(core) ? div().flex_none().px(4).rounded(RADIUS).bg(o.code ?? t.codeBg).font_family(MONO).text_size(o.codeSize ?? 11.5).child(core)
    : null;
  if (!el) return div().flex_none().mr(4).child(w);
  return h_flex().flex_none().mr(4).items_center().child(el).when(Boolean(trail), (h) => h.child(div().child(trail)));
}

function inline(t, id, text, o = {}) {
  const lines = text.split("\n");
  if (!lines.some((l) => LINKS[l.trim()] || PICK.test(l))) return div().min_w(0).child(text);
  return v_flex().min_w(0).children(lines.map((line, i) => {
    const whole = LINKS[line.trim()];
    if (whole) return h_flex().child(link(t, `${id}-${i}`, line.trim(), whole, o));
    const words = line.split(/\s+/).filter(Boolean);
    return h_flex().flex_wrap().items_center().min_h(o.lineHeight ?? 18).children(words.map((w, j) => word(t, `${id}-${i}-${j}`, w, o)));
  }));
}

// Your messages: Whitby blue, on the right, selectable as the agent's replies are. Faded
// while on their way, with a line under one that's queued (and what you can do about it),
// or, in the warning color with a warning mark, one that wasn't sent.
function userMessage(t, it, faded, caption, action, warn) {
  // Capped at 80% of the column, so long messages wrap rather than run off the left. A text
  // view in white on the blue takes its links and code from the white.
  const key = `user-md-${it.at ?? 0}-${it.text.length}`;
  return v_flex().w_full().items_end().gap(4)
    .child(div().max_w("80%").min_w(0).px(14).py(9).rounded(RADIUS).bg(t.solid).opacity(faded ? 0.55 : 1)
      .child(TextView.markdown(key, asMarkdown(fromAgent(it.text.trim()))).selectable(true)
        .text_color(t.solid_foreground).text_size(13.5).line_height("20px")))
    .when(Boolean(caption), (el) => el.child(h_flex().gap(4).items_center().text_size(10.5).text_color(warn ?? t.muted)
      .child(icon(warn ? "circle-alert" : "clock", 11))
      .child(div().child(caption))
      .when(Boolean(action), (row) => row
        .child(div().child("·"))
        .child(div().id(`${key}-act`).text_color(t.link).cursor_pointer().hover((s) => s.underline())
          .on_click((_e, cx) => action.run(cx)).child(action.label)))));
}

// Your words as markdown that shows them as written: every mark markdown would act on
// escaped ("/" too, so no web address turns into a link), a line's indent kept, and each
// line break kept. A text view on Whitby's blue keeps the theme's colors for links and code
// (blue links, light code), which can't be read there, so addresses and paths stay text.
function asMarkdown(text) {
  return text.split("\n").map((line) => {
    const indent = line.match(/^ */)[0];
    return "\u00a0".repeat(indent.length) + literal(line.slice(indent.length));
  }).join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1  \n");
}

const literal = (s) => s.replace(/[\\`*_{}[\]()#+\-.!|<>~/:]/g, "\\$&");

// Text the chat draws itself (an agent's question) that you can select and copy: what's in
// it picked out as inline shows it, web addresses and known link words (LINKS) as links and
// paths as inline code, the rest as written (see asMarkdown).
function copyable(id, text) {
  const word = (w) => {
    const trail = w.match(TRAIL)?.[0] ?? "";
    const core = trail ? w.slice(0, -trail.length) : w;
    if (URL.test(core)) return `[${literal(core)}](<${core}>)${literal(trail)}`;
    if (PATH.test(core) && !core.includes("`")) return `\`${core}\`${literal(trail)}`;
    return literal(w);
  };
  const md = text.split("\n").map((line) => {
    const whole = LINKS[line.trim()];
    if (whole) return `[${literal(line.trim())}](<${whole}>)`;
    const indent = line.match(/^ */)[0];
    return "\u00a0".repeat(indent.length) + line.slice(indent.length).split(/(\s+)/).map((w, i) => (i % 2 ? w : word(w))).join("");
  }).join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1  \n");
  return TextView.markdown(id, md).selectable(true);
}

// A terminal's lines to select and copy, in its columns: every run of spaces kept (one
// space of each, so a long line still wraps there).
function screenText(id, text) {
  const md = text.split("\n").map((line) => {
    const indent = line.match(/^ */)[0];
    return "\u00a0".repeat(indent.length) + literal(line.slice(indent.length)).replace(/ {2,}/g, (run) => `${"\u00a0".repeat(run.length - 1)} `);
  }).join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1  \n");
  return TextView.markdown(id, md).selectable(true);
}

// The agent's replies: markdown in a grey bubble, on the left.
// A single newline is a line break, as in a chat and in the agent's own terminal, so a
// poem or a list of lines keeps its lines. Fenced code is left as it is.
function breaks(md) {
  return md.split(/(```[\s\S]*?```)/g)
    .map((part, i) => (i % 2 ? part : part.split("\n").map(ticks).join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1  \n")))
    .join("");
}

// Inline code that ends in a backtick, as agents write it: `cmd-`` (one backtick to open,
// two to close), which markdown leaves as plain text, backticks and all. Each such span
// becomes the code it means (`` cmd-` ``). A span markdown already closes, with a run of
// backticks as long as its opener, is left as it is.
function ticks(line) {
  const runs = [...line.matchAll(/`+/g)];
  let out = "", at = 0;
  for (let i = 0; i < runs.length; i++) {
    const n = runs[i][0].length;
    const close = runs.findIndex((r, j) => j > i && r[0].length === n);
    if (close >= 0) { i = close; continue; }
    const open = runs[i].index, next = runs[i + 1];
    if (n !== 1 || next?.[0].length !== 2 || next.index === open + 1) continue;
    out += line.slice(at, open) + "`` " + line.slice(open + 1, next.index) + "` ``";
    at = next.index + 2;
    i++;
  }
  return out + line.slice(at);
}

// A table's row (|---|---|, ---|---) under its header. A bubble sized to its words leaves
// a table almost no width, its columns a letter wide or none, so a reply with one fills the
// chat's width.
const TABLE = /^\s*\|?(\s*:?-+:?\s*\|)+\s*(:?-+:?\s*)?$/m;

// How long a reply's copy button shows its check once it has copied.
const COPIED = 1500;

// An agent's reply, in a grey bubble on the left. While the pointer is on its row, a button
// just past the bubble's top right corner (in the room the row leaves on the right, so it
// covers none of the text) copies the reply as markdown, as the agent wrote it.
function reply(v, t, key, it) {
  const copied = v.copied?.key === key && Date.now() - v.copied.at < COPIED;
  const copy = div().id(`reply-copy-${key}`).absolute().top(0).right(-30).size(24).flex().items_center().justify_center()
    .rounded(RADIUS).bg(t.front).border(1).border_color(t.border).cursor_pointer()
    .text_color(copied ? t.word.working : t.muted).hover((s) => s.text_color(t.foreground).bg(t.rowHover))
    .tooltip(copied ? "Copied" : "Copy as Markdown")
    .on_click((_e, cx) => {
      cx.write_to_clipboard(it.text ?? "");
      v.copied = { key, at: Date.now() };
      cx.notify();
      cx.timer.after(COPIED, (cx) => cx.notify());
    })
    .child(icon(copied ? "check" : "copy", 12));
  return h_flex().id(`reply-${key}`).w_full().justify_start().pr(64)
    .on_hover((on, cx) => {
      if (on) v.replyHover = key;
      else if (v.replyHover === key) v.replyHover = null;
      cx.notify();
    })
    .child(v_flex().relative().min_w(0).when(TABLE.test(it.text ?? ""), (el) => el.flex_1()).px(14).py(9).rounded(RADIUS).bg(bubble(t)).text_color(t.foreground).text_size(13.5)
      .child(TextView.markdown(`chat-md-${key}`, breaks(it.text || " ")).selectable(true).on_link_click(openLink))
      .when(v.replyHover === key || copied, (el) => el.child(copy)));
}

function toggle(v, key, cx) {
  v.open.has(key) ? v.open.delete(key) : v.open.add(key);
  v.keepAt = Date.now();
  cx.notify();
}

// Tool calls and reasoning fold into short chips, one per kind of work in a run of them:
// "Ran 2 commands", "Edited 3 files", "Reasoning". A click opens a chip: its calls, each
// with what it ran and a check, a spinner or a cross, and a call's output on a click. A
// call still running has its own chip, "Running · <what>", with a spinner.
const FOLD = {
  command: { icon: "square-terminal", say: (n) => (n === 1 ? "Ran a command" : `Ran ${n} commands`) },
  edit: { icon: "file", say: (n) => (n === 1 ? "Edited a file" : `Edited ${n} files`) },
  read: { icon: "file", say: (n) => (n === 1 ? "Read a file" : `Read ${n} files`) },
  search: { icon: "search", say: (n) => (n === 1 ? "Searched the code" : `Searched the code ${n} times`) },
  web: { icon: "search", say: (n) => (n === 1 ? "Searched the web" : `Searched the web ${n} times`) },
  agent: { icon: "sparkles", say: (n) => (n === 1 ? "Ran a subagent" : `Ran ${n} subagents`) },
  tool: { icon: "wrench", say: (n, calls) => (n === 1 ? `Used ${calls[0].name}` : `Used ${n} tools`) },
  thinking: { icon: "sparkles", say: () => "Reasoning" },
  mcp: { icon: "wrench", say: (_n, calls) => `Called ${[...new Set(calls.map((c) => mcpServer(c.name)))].join(", ")}` },
};

// An MCP tool's server and tool ("mcp__linear__get_issue": linear, get_issue), as Claude
// Code names them ("Called linear").
const mcpServer = (name) => String(name).split("__")[1]?.replace(/^claude_ai_/, "") ?? name;
const callName = (name) => (/^mcp__/.test(name) ? String(name).split("__").slice(1).join(" · ").replace(/^claude_ai_/, "") : name);

function toolKind(it) {
  if (it.kind === "thinking") return "thinking";
  if (/^mcp__/.test(it.name ?? "")) return "mcp";
  const n = (it.name ?? "").toLowerCase();
  if (/web|fetch|url|browse/.test(n)) return "web";
  if (/bash|shell|command|terminal|exec|^run/.test(n)) return "command";
  if (/^task$|agent/.test(n)) return "agent";
  if (/edit|write|replace|patch|notebook|create/.test(n)) return "edit";
  if (/read|view|open/.test(n)) return "read";
  if (/grep|glob|search|find|list|ls\b|dir/.test(n)) return "search";
  return "tool";
}

// How many a chip stands for: files for edits and reads, calls for the rest.
function folded(kind, calls) {
  const n = kind === "edit" || kind === "read" ? new Set(calls.map((c) => c.detail || c.id)).size : calls.length;
  return FOLD[kind].say(n, calls);
}

function mark(t, status) {
  if (status === "running") return svg(ICON_LOADER).size(11).flex_none().text_color(t.muted).spin(900);
  if (status === "failed") return div().flex_none().text_size(11.5).text_color(t.word.error).child("✕");
  if (status === "stopped") return div().flex_none().text_size(11.5).text_color(t.muted).child("–");
  return div().flex_none().text_size(11.5).text_color(t.word.working).child("✓");
}

function chip(v, t, key, group) {
  const open = v.open.has(key);
  const running = group.kind === "running";
  const failed = group.calls.filter((c) => c.status === "failed").length;
  const call = group.calls[0];
  const label = running ? `Running · ${tidy(call.detail) || call.name}` : folded(group.kind, group.calls);
  const opens = !running || Boolean(call.output);
  return h_flex().id(`chip-${key}`).flex_none().max_w(420).h(26).px(9).gap(6).items_center().rounded(RADIUS)
    .border(1).border_color(open ? t.fade(0.45) : t.border).bg(t.front).text_size(12).text_color(open ? t.foreground : t.muted)
    .when(opens, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground).bg(t.rowHover)).on_click((_e, cx) => toggle(v, key, cx)))
    .child(running ? svg(ICON_LOADER).size(12).flex_none().spin(900) : icon(FOLD[group.kind].icon, 12))
    .child(div().min_w(0).truncate().child(label))
    .when(failed > 0, (el) => el.child(div().flex_none().text_color(t.word.error).child(`· ${failed} failed`)))
    .when(opens, (el) => el.child(icon(open ? "sidebar-chevron-down" : "sidebar-chevron-right", 9)));
}

function output(t, text) {
  const lines = text.split("\n");
  const shown = lines.length > 18 ? [...lines.slice(0, 18), `… ${lines.length - 18} more lines`].join("\n") : text;
  return div().mt(2).mb(4).px(8).py(6).rounded(RADIUS).bg(t.canvas).border(1).border_color(t.border)
    .font_family(MONO).text_size(11).line_height("16px").text_color(t.muted).child(shown);
}

// An open chip's calls: what each ran and how it went; a click shows its output.
function calls(v, t, address, group) {
  if (group.kind === "thinking") {
    return v_flex().gap(8).children(group.calls.map((it) => div().ml(6).pl(12).pr(64).border_l(2).border_color(t.border)
      .text_size(12.5).line_height("19px").text_color(t.muted).child(it.text)));
  }
  return v_flex().gap(1).children(group.calls.flatMap((it) => {
    const key = `${address}-call-${it.index}`;
    const out = (it.output ?? "").trim();
    const row = h_flex().id(`row-${key}`).px(8).py(4).gap(8).items_center().rounded(RADIUS)
      .when(Boolean(out), (el) => el.cursor_pointer().hover((s) => s.bg(t.rowHover)).on_click((_e, cx) => toggle(v, key, cx)))
      .child(div().flex_none().text_size(12).font_weight(600).text_color(t.foreground).child(callName(it.name)))
      .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11.5).text_color(t.muted).child(tidy(it.detail)))
      .child(mark(t, it.status));
    return v.open.has(key) && out ? [row, output(t, out)] : [row];
  }));
}

// The background work an agent has going (see chat-agents.js): its subagents first, then
// its commands, monitors and loops, each kind by when it started.
const WORK_ORDER = ["subagent", "command", "monitor", "loop"];
const WORK_LABEL = { subagent: "Subagent", command: "Shell", monitor: "Monitor", loop: "Loop" };
function liveWork(feed, more = []) {
  return [...(feed?.work?.values() ?? []), ...more].sort((a, b) => WORK_ORDER.indexOf(a.type) - WORK_ORDER.indexOf(b.type) || (a.at ?? 0) - (b.at ?? 0));
}

// The agents it started as terminals of their own (`hc run`), as the sidebar nests them under
// it, while they work: its session has only the command that started each one.
function startedWork(address) {
  return children(address).filter((c) => subStatus(c) === "working").map((c) => {
    const title = childTitle(c), doing = paneTitle({ title: c.terminal.title, program: c.terminal.program });
    return { id: c.address, type: "subagent", title, detail: doing && doing !== title ? doing : STATE.working, at: c.terminal.created_ms };
  });
}

// "3m 5s", as the agents count their background work's time.
function elapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

// Grok's queue, under the background-work list: the messages it holds while it works, as
// its terminal lists them (see readQueue), each with Send now (see pushQueued), which stops
// its turn and runs that message next. Open as it starts; its chevron, in the same place
// open or folded, folds it to one line: how many are queued. Grok lists three at a time:
// with more, the wheel scrolls its list (see scrollQueue), and an arrow under the rows
// points down while there's more below, up once you're at the bottom, as the
// background-work list's does.
function queueList(v, t, address) {
  const q = v.agentQueues.get(address);
  if (!q?.count) return null;
  const shut = v.queueShut.has(address) || !q.rows.length;
  const box = v_flex().id(`queue-${address}`).relative().w_full().rounded(RADIUS).bg(t.front).border(1).border_color(t.border).pt(4);
  const fold = div().id(`queue-fold-${address}`).absolute().top(4 + (WORK_ROW - 20) / 2).right(6).w(20).h(20).flex().items_center().justify_center()
    .rounded(RADIUS).cursor_pointer().text_color(t.muted).hover((s) => s.text_color(t.foreground).bg(t.rowHover))
    .on_click((_e, cx) => {
      if (v.queueShut.has(address)) v.queueShut.delete(address);
      else v.queueShut.add(address);
      cx.notify();
    })
    .child(icon(shut ? "sidebar-chevron-right" : "sidebar-chevron-down", 9));
  const line = () => h_flex().h(WORK_ROW).pl(10).pr(30).gap(8).items_center().text_size(12)
    .child(div().flex_none().w(12).flex().justify_center().text_color(t.muted).child(icon("clock", 12)));
  if (shut) {
    return box.pb(4).child(line().child(div().flex_none().font_weight(500).text_color(t.foreground)
      .child(`${q.count} queued message${q.count === 1 ? "" : "s"}`))).child(fold);
  }
  const pushing = v.pushing.get(address);
  const rows = q.rows.map((r) => line().id(`queue-${address}-${r.n}`).flex_none()
    .child(div().flex_none().w(22).text_size(11).text_color(t.muted).child(`#${r.n}`))
    .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.text))
    .child(pushing === r.n ? div().flex_none().text_size(11.5).text_color(t.muted).child("Sending now…")
      : div().id(`queue-${address}-${r.n}-now`).flex_none().text_size(11.5).text_color(t.link)
        .when(!pushing, (el) => el.cursor_pointer().hover((s) => s.underline()).on_click((_e, cx) => pushQueued(v, address, r, cx)))
        .opacity(pushing ? 0.5 : 1)
        .child("Send now")));
  if (q.count <= q.rows.length) return box.pb(4).children(rows).child(fold);
  // A row a step, the wheel's travel short of one kept for the next.
  const wheel = (e, cx) => {
    const travel = (v.queueWheel.get(address) ?? 0) + e.delta.y;
    const steps = Math.trunc(travel / WORK_ROW);
    v.queueWheel.set(address, travel - steps * WORK_ROW);
    if (steps) scrollQueue(v, address, -steps, cx);
  };
  return box
    .child(v_flex().id(`queue-rows-${address}`).on_scroll_wheel(wheel).children(rows))
    .child(h_flex().id(`queue-more-${address}`).flex_none().h(WORK_EDGE).justify_center().items_center().text_color(t.muted)
      .child(icon(q.rows[q.rows.length - 1].n < q.count ? "sidebar-chevron-down" : "chevron-up", 9)))
    .child(fold);
}

// The background-work list: its rows, how many show at once (the rest scroll), and the
// strip under them that points to the rows scrolled out of sight.
const WORK_ROW = 26, WORK_ROWS = 8, WORK_EDGE = 12;

// The shown agent's background work, above the reply box, as its terminal lists it: each
// subagent's task, what it's doing now, how long it has run and the tokens in its latest
// request; each background command and monitor (Grok's watchers) and how long it has run;
// each loop, how often it runs and when next. Up to WORK_ROWS show; the rest scroll, with an
// arrow at the bottom: down while there's more below, up once you're at the bottom. Its
// chevron, in the same place open or folded, opens it; folded (as it starts) it's one line:
// how many are running, of each kind.
function workList(v, t, address, feed) {
  // A swarm's members are the swarm panel's (see swarmPanel).
  const all = liveWork(feed, startedWork(address)).filter((w) => !(w.worker && feed?.swarm?.members?.length));
  if (!all.length) return null;
  const now = Date.now();
  const shut = !v.workOpen.has(address);
  const box = v_flex().id(`work-${address}`).relative().w_full().rounded(RADIUS).bg(t.front).border(1).border_color(t.border);
  const fold = div().id(`work-fold-${address}`).absolute().top(4 + (WORK_ROW - 20) / 2).right(6).w(20).h(20).flex().items_center().justify_center()
    .rounded(RADIUS).cursor_pointer().text_color(t.muted).hover((s) => s.text_color(t.foreground).bg(t.rowHover))
    .on_click((_e, cx) => {
      if (shut) v.workOpen.add(address);
      else v.workOpen.delete(address);
      cx.notify();
    })
    .child(icon(shut ? "sidebar-chevron-right" : "sidebar-chevron-down", 9));
  if (shut) {
    // "4 subagents running", or with more than one kind "18 background tasks running." and
    // then "11 shells, 7 monitors".
    const kinds = WORK_ORDER.map((type) => [type, all.filter((w) => w.type === type).length]).filter(([, n]) => n);
    const many = ([type, n]) => `${n} ${WORK_LABEL[type].toLowerCase()}${n === 1 ? "" : "s"}`;
    const head = kinds.length === 1 ? `${many(kinds[0])} running` : `${all.length} background tasks running.`;
    const parts = kinds.length === 1 ? "" : kinds.map(many).join(", ");
    const spin = all.some((w) => w.type === "subagent");
    return box.py(4)
      .child(h_flex().h(WORK_ROW).pl(10).pr(30).gap(8).items_center().text_size(12)
        .child(div().flex_none().w(12).flex().justify_center().text_color(t.muted)
          .child(spin ? svg(ICON_LOADER).size(11).flex_none().spin(900) : icon("square-terminal", 12)))
        .child(div().flex_none().font_weight(500).text_color(t.foreground).child(head))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(parts)))
      .child(fold);
  }
  const tokens = (n) => (n ? `↓ ${n >= 1000 ? `${(n / 1000).toFixed(1)}k` : n} tokens` : null);
  const rows = all.map((w) => {
      const info = w.type === "subagent" ? feed?.agents?.get(w.id) : null;
      const doing = w.type === "subagent" ? info?.doing ?? (w.detail || "Starting") : w.type === "loop" ? w.every ?? "" : w.detail ?? "";
      const facts = w.type === "loop"
        ? (w.next && w.next > now ? `next in ${elapsed(w.next - now)}` : "")
        : [w.at ? elapsed(now - w.at) : null, tokens(info?.tokens)].filter(Boolean).join(" · ");
      const mark = w.type === "monitor" ? icon("eye", 12) : w.type === "loop" ? icon("repeat", 12)
        : w.type === "command" ? icon("square-terminal", 12) : svg(ICON_LOADER).size(11).flex_none().spin(900);
      return h_flex().id(`work-${w.id}`).flex_none().h(WORK_ROW).pl(10).pr(30).gap(8).items_center().text_size(12)
        .child(div().flex_none().w(12).flex().justify_center().text_color(t.muted).child(mark))
        .child(div().flex_none().w(58).text_size(11).text_color(t.muted).child(WORK_LABEL[w.type] ?? ""))
        .child(div().flex_none().max_w(280).truncate().font_weight(500).text_color(t.foreground).child(tidy(w.title) || w.type))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).when(w.type === "command", (el) => el.font_family(MONO).text_size(11.5)).child(tidy(doing)))
        .child(div().flex_none().text_size(11.5).text_color(t.muted).child(facts));
  });
  if (rows.length <= WORK_ROWS) return box.py(4).children(rows).child(fold);
  // More than fit: a window on the rows that the wheel moves, over a fixed strip for the arrow.
  const room = (rows.length - WORK_ROWS) * WORK_ROW;
  const top = Math.min(room, v.workTop.get(address) ?? 0);
  return box.pt(4)
    .child(div().id(`work-rows-${address}`).relative().flex_none().h(WORK_ROWS * WORK_ROW).overflow_hidden()
      .on_scroll_wheel((e, cx) => {
        const next = Math.max(0, Math.min(room, top - e.delta.y));
        if (next === top) return;
        v.workTop.set(address, next);
        cx.notify();
      })
      .child(v_flex().absolute().left(0).right(0).top(-top).children(rows)))
    .child(h_flex().id(`work-more-${address}`).flex_none().h(WORK_EDGE).justify_center().items_center().text_color(t.muted)
      .child(icon(top < room ? "sidebar-chevron-down" : "chevron-up", 9)))
    .child(fold);
}

// The swarm panel: an Antigravity swarm the shown agent leads or works in (see agySwarm in
// chat-agents.js), above the reply box, in place of its members' rows in the background-work
// list. Folded (as it starts) it's one line: the swarm's name, a bee for each member, how
// many of its groups of work are done and how long it has run. Open, a honeycomb beside the
// board: a cell for each member, the leader's in the middle and each group's members side
// by side, its bee, its name and what it's doing; and the posts, newest first (a cell's
// click shows only the posts to and from it; a post's, all of it). A bee beats its wings and
// bobs while its member works, sleeps while it waits, and its cell glows in its colour;
// a stopped member's cell is capped with honey, and the swarm's leader's too once the swarm
// is done. Each new post sends a bee from its writer's cell to each member it names (a dot
// along the folded line) and its first words show at the cell it reached; a post to the
// whole board ripples out from its writer's. A member stopped flies home to the leader.
const BEES = "mods/whitby/bees";
const SWARM_READ = 2000;
const SWARM_MAX = 19;
const BOARD_PAGE = 40;
const FLY = 800, SAY = 2600, FADE = 400, FX_GAP = 350;
const HUES = [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60];
// Each member's colour by Antigravity's own rule, so it's the same here as on its board.
const hueOf = (name) => (name === "coordinator" ? 46 : HUES[[...name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % 12]);
function hsl(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return "#" + [f(0), f(8), f(4)].map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
}
const honey = (t) => (t.dark
  ? { fill: "#eaa83f", cap: "#f5cf80", edge: "#c98a22", ink: "#4a2f06" }
  : { fill: "#e8a23a", cap: "#f6d48e", edge: "#b9771b", ink: "#57380a" });
const nameColor = (t, name) => hsl(hueOf(name), 65, t.dark ? 72 : 36);

// Where a swarm effect is: waiting to start, on its way, its words showing, fading, gone.
function swarmPhase(f, now) {
  const d = now - f.at;
  return d < 0 ? "start" : d < FLY ? "fly" : d < FLY + SAY - FADE ? "say" : d < FLY + SAY ? "fade" : "gone";
}

// What the newest read brought that the panel shows moving: each new post, and each member
// newly stopped. The first read of a swarm shows what's there already, unmoving.
function swarmFx(feed, s) {
  const now = Date.now(), before = feed.swarm, seen = feed.swarmSeen;
  feed.swarmSeen = s?.head ?? null;
  if (!s || !before || seen == null) return;
  const names = new Set(s.members.map((m) => m.name));
  let k = 0;
  for (const p of s.posts) {
    if (p.seq <= seen || !names.has(p.agent)) continue;
    const to = p.to === "all" ? [...names].filter((n) => n !== p.agent) : p.to.filter((n) => names.has(n));
    feed.swarmFx.push({ id: `p${p.seq}`, kind: p.to === "all" || !to.length ? "board" : "post", from: p.agent, to, text: p.text, at: now + 250 + FX_GAP * k++ });
  }
  const was = new Map(before.members.map((m) => [m.name, m.stopped]));
  for (const m of s.members) {
    if (m.stopped && was.get(m.name) === false && m.name !== s.leader) feed.swarmFx.push({ id: `home-${m.name}`, kind: "home", from: m.name, to: [s.leader], at: now + 250 + FX_GAP * k++ });
  }
  feed.swarmFx = feed.swarmFx.filter((f) => swarmPhase(f, now) !== "gone").slice(-40);
}

// A member's bee, 20 by 16 pixels at `scale`: wings beating while it works, folded and its
// eyes shut while it waits, folded once it's done. The leader wears a crown.
function bee(id, name, state, scale) {
  const w = 20 * scale, h = 16 * scale, hue = hueOf(name);
  // Each layer in a box of its own: an image placed by itself over another doesn't draw.
  const layer = (file) => div().absolute().left(0).top(0).w(w).h(h).child(image(`${BEES}/${file}`).w(w).h(h));
  const el = div().id(id).relative().w(w).h(h).flex_none();
  if (state === "working") {
    el.child(layer("wings-raised.svg").loop("opacity", { from: 1, to: 0, period: 240, easing: "linear" }))
      .child(layer("wings-lowered.svg").loop("opacity", { from: 0, to: 1, period: 240, easing: "linear" }));
  } else el.child(layer("wings-lowered.svg"));
  el.child(layer(`body-${hue}${state === "waiting" ? "-asleep" : ""}.svg`));
  return name === "coordinator" ? el.child(layer("crown-gold.svg")) : el;
}
// The bee bobbing while it works, with a "z" drifting up from it while it waits.
function hoveringBee(id, name, state, scale) {
  const w = 20 * scale, h = 16 * scale;
  const box = div().id(`${id}-box`).relative().w(w).h(h + 4).flex_none();
  const inner = div().id(`${id}-bob`).absolute().left(0).top(2).child(bee(id, name, state, scale));
  box.child(state === "working" ? inner.loop("top", { from: 3, to: 0, period: 1600 }) : inner);
  if (state === "waiting") {
    box.child(div().id(`${id}-z`).absolute().left(w - 4).top(-2).text_size(9).font_family(MONO).font_weight(600)
      .loop("top", { from: 2, to: -8, period: 2800, easing: "ease-out" }).loop("opacity", { from: 0.9, to: 0, period: 2800, easing: "ease-out" })
      .child("z"));
  }
  return box;
}

// The comb's cells: the middle one, then each ring around it clockwise from the top
// (flat-topped hexagons, in axial coordinates).
function combSlots(n) {
  const out = [[0, 0]];
  const turns = [[1, 0], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, -1]];
  for (let k = 1; out.length < n; k++) {
    let q = 0, r = -k;
    for (const [dq, dr] of turns) for (let i = 0; i < k; i++) { out.push([q, r]); q += dq; r += dr; }
  }
  return out.slice(0, n);
}
function combLayout(n) {
  const small = n > 7;
  const R = small ? 36 : 52, H = R * Math.sqrt(3) / 2, W = 300, HT = small ? 316 : 280;
  const at = ([q, r]) => [W / 2 + 1.5 * R * q, HT / 2 + Math.sqrt(3) * R * (r + q / 2)];
  return { R, H, W, HT, scale: small ? 1.8 : 2.4, cells: combSlots(n).map(at), empty: combSlots(small ? 37 : 19).slice(n).map(at) };
}

// The state a member's bee and cell show: done once stopped (and the leader once the swarm
// is), else at work or waiting.
const memberState = (s, m) => (m.stopped || (s.done && m.name === s.leader) ? "done" : m.working ? "working" : "waiting");

function swarmPanel(v, t, address, feed) {
  const s = feed?.swarm;
  if (!s?.members?.length) return null;
  const now = Date.now();
  const open = v.swarmOpen.has(address);
  const hy = honey(t);
  const members = s.members.slice(0, SWARM_MAX);
  const index = new Map(members.map((m, i) => [m.name, i]));
  const fx = (feed.swarmFx ?? []).map((f) => ({ f, phase: swarmPhase(f, now) })).filter((x) => x.phase !== "gone");
  for (const x of fx) x.f.drawn = x.phase;
  const groupsDone = s.groups.filter((g) => s.done || g.members.every((n) => s.members.find((m) => m.name === n)?.stopped)).length;
  const first = s.posts[0]?.at, lastAt = s.posts[s.posts.length - 1]?.at;
  const ran = first ? elapsed((s.done ? lastAt : now) - first) : "";
  const fold = div().id(`swarm-fold-${address}`).flex_none().w(20).h(20).flex().items_center().justify_center()
    .rounded(RADIUS).cursor_pointer().text_color(t.muted).hover((st) => st.text_color(t.foreground).bg(t.rowHover))
    .on_click((_e, cx) => {
      if (open) v.swarmOpen.delete(address); else v.swarmOpen.add(address);
      cx.notify();
    })
    .child(icon(open ? "sidebar-chevron-down" : "sidebar-chevron-right", 9));
  const pips = h_flex().flex_none().gap(2).children(s.groups.map((g, i) => svg(`${BEES}/cell.svg`).w(11).h(10).flex_none()
    .text_color(s.done || g.members.every((n) => s.members.find((m) => m.name === n)?.stopped) ? hy.fill : t.border)
    .id(`swarm-pip-${address}-${i}`).tooltip(g.title)));
  const progress = h_flex().flex_none().gap(7).items_center().text_size(12).text_color(t.muted)
    .when(s.groups.length > 0, (el) => el.child(pips))
    .child(s.done ? "Swarm done" : s.groups.length ? `${groupsDone} of ${s.groups.length} done` : `${members.length} members`);
  // The title as wide as it is, and the folded line's bees cut off on the right where there
  // isn't room for them all (see swarmStrip): never the fold button pushed out.
  const titles = v_flex().flex_auto().min_w(60).gap(2)
    .child(div().truncate().text_size(13).font_weight(600).text_color(t.foreground).child(s.title))
    .when(open && Boolean(s.goal), (el) => el.child(div().truncate().text_size(11.5).text_color(t.muted).child(s.goal)));
  const bar = h_flex().w_full().gap(10).items_center().pl(12).pr(8).py(open ? 9 : 5)
    .child(svg(`${BEES}/cell-edge.svg`).w(18).h(16).flex_none().text_color(hy.edge))
    .child(titles)
    .when(!open, (el) => el.child(swarmStrip(v, t, address, s, members, fx)))
    .child(progress)
    .when(Boolean(ran), (el) => el.child(div().flex_none().text_size(12).text_color(t.muted).child(ran)))
    .child(fold);
  const box = v_flex().id(`swarm-${address}`).w_full().rounded(RADIUS).bg(t.front).border(1).border_color(t.border).child(bar);
  if (!open) return box;
  return box.child(h_flex().w_full().border_t(1).border_color(t.border).items_start()
    .child(swarmComb(v, t, address, s, members, index, fx, hy))
    .child(swarmBoard(v, t, address, s, combLayout(members.length).HT)));
}

// The folded line's bees, with a dot flying from a post's writer to each member it names.
function swarmStrip(v, t, address, s, members, fx) {
  const SC = 1.5, step = 20 * SC + 4;
  const x = (name) => members.findIndex((m) => m.name === name) * step + (20 * SC) / 2;
  const row = h_flex().id(`swarm-strip-${address}`).relative().flex_shrink(1000).min_w(0).overflow_hidden().h(34).gap(4).items_center();
  for (const m of members) {
    const state = memberState(s, m);
    // The bee in the middle of the line, as drawn (its box is 2 taller below than above).
    const cell = div().id(`swarm-sb-${address}-${m.name}`).relative().flex_none().w(20 * SC).h(34).pb(2).flex().items_center().justify_center()
      .tooltip(`${m.name}${s.tasks[m.name] ? ` · ${s.tasks[m.name]}` : ""}`);
    // A finished member's bee sits in a honey cell, both centred in the line.
    if (state === "done") cell.child(svg(`${BEES}/cell.svg`).absolute().left(-1).top(3).w(32).h(28).text_color(honey(t).cap));
    row.child(cell.child(hoveringBee(`swarm-sbee-${address}-${m.name}`, m.name, state, SC)));
  }
  for (const { f, phase } of fx) {
    if (phase === "say" || phase === "fade") continue;
    for (const to of f.to) {
      if (x(f.from) < 0 || x(to) < 0) continue;
      const there = phase === "fly";
      row.child(div().id(`swarm-dot-${address}-${f.id}-${to}`).absolute().w(7).h(7).rounded(4).bg(hsl(hueOf(f.from), 75, 55))
        .left((there ? x(to) : x(f.from)) - 3.5).top(14).opacity(there ? 1 : 0)
        .transition("left", { duration: FLY, easing: "ease-in-out" }).transition("opacity", 150));
    }
  }
  return row;
}

// The honeycomb: each member's cell, the empty ones around them, and what flies between.
function swarmComb(v, t, address, s, members, index, fx, hy) {
  const L = combLayout(members.length);
  const { R, H, W, HT, scale } = L;
  const filter = v.swarmFilter.get(address);
  const comb = div().id(`swarm-comb-${address}`).relative().flex_none().w(W).h(HT).overflow_hidden();
  const at = (x, y) => [x - R, y - H];
  const shape = (file, x, y, color) => { const [l, tp] = at(x, y); return svg(`${BEES}/${file}`).absolute().left(l).top(tp).w(2 * R).h(2 * H).text_color(color); };
  for (const [x, y] of L.empty) comb.child(shape("cell-edge.svg", x, y, alpha(t.foreground, t.dark ? 0.07 : 0.06)));
  // The members a messenger just reached flash their edge.
  const reached = new Set(fx.filter((x) => x.phase === "say").flatMap((x) => x.f.to));
  members.forEach((m, i) => {
    const [x, y] = L.cells[i];
    const state = memberState(s, m), hue = hueOf(m.name);
    if (state === "working") {
      comb.child(shape("cell.svg", x, y, alpha(hsl(hue, 75, 55), 0.13)));
      comb.child(div().id(`swarm-glow-${address}-${m.name}`).absolute().left(0).top(0).w(W).h(HT)
        .loop("opacity", { from: 0.08, to: 0.45, period: 2200 }).child(shape("cell-glow.svg", x, y, hsl(hue, 85, 60))));
    } else if (state === "done") {
      comb.child(shape("cell.svg", x, y, hy.cap));
    } else comb.child(shape("cell.svg", x, y, t.front));
    const edge = reached.has(m.name) ? hsl(hue, 75, 55) : state === "done" ? hy.edge : state === "working" ? alpha(hsl(hue, 70, 50), 0.6) : t.border;
    comb.child(shape("cell-edge.svg", x, y, edge));
    const doing = state === "done" ? "done" : state === "working" ? m.doing || "Working" : m.wake === "mentions" ? "asleep" : "waiting";
    const [l, tp] = at(x, y);
    // Posts for it (to it or to everyone) it hasn't read: what clicking its cell shows past its
    // last read, not every post since.
    const unread = state === "waiting" ? s.posts.filter((p) => p.seq > m.lastRead && p.agent !== m.name && (p.to === "all" || p.to.includes(m.name))).length : 0;
    comb.child(v_flex().id(`swarm-cell-${address}-${m.name}`).absolute().left(l + R * 0.25).top(tp + 4).w(R * 1.5).h(2 * H - 8)
      .items_center().justify_center().gap(1).cursor_pointer()
      .tooltip(`${m.name}${s.tasks[m.name] ? ` · ${s.tasks[m.name]}` : ""}${m.model ? ` · ${m.model}` : ""}`)
      .on_click((_e, cx) => {
        if (v.swarmFilter.get(address) === m.name) v.swarmFilter.delete(address); else v.swarmFilter.set(address, m.name);
        cx.notify();
      })
      .child(hoveringBee(`swarm-bee-${address}-${m.name}`, m.name, state, scale))
      .child(div().text_size(R > 40 ? 10.5 : 9.5).font_family(MONO).font_weight(600).when(filter === m.name, (el) => el.underline())
        .text_color(state === "done" ? hy.ink : nameColor(t, m.name)).child(m.name))
      .when(R > 40, (el) => el.child(div().max_w(R * 1.6).truncate().text_size(10).text_color(state === "done" ? hy.ink : t.muted).child(doing))));
    if (unread > 0) {
      comb.child(div().id(`swarm-unread-${address}-${m.name}`).absolute().left(x + R * 0.28).top(y - H + 6).h(16).min_w(16).px(4).rounded(8)
        .flex().items_center().justify_center().bg(hsl(hue, 65, 48)).text_color("#ffffff").text_size(9.5).font_family(MONO).font_weight(600)
        .child(String(unread)));
    }
  });
  // Messengers and their trails; a post to the whole board ripples from its writer.
  for (const { f, phase } of fx) {
    const i = index.get(f.from);
    if (i == null) continue;
    const [fx0, fy0] = L.cells[i];
    if (f.kind === "board" && (phase === "start" || phase === "fly")) {
      const grow = phase === "fly" ? 1.7 : 1;
      comb.child(svg(`${BEES}/cell-edge.svg`).id(`swarm-ripple-${address}-${f.id}`).absolute()
        .left(fx0 - R * grow).top(fy0 - H * grow).w(2 * R * grow).h(2 * H * grow).text_color(hsl(hueOf(f.from), 75, 55))
        .opacity(phase === "fly" ? 0 : 0.8)
        .transition("left", FLY).transition("top", FLY).transition("width", FLY).transition("height", FLY).transition("opacity", FLY));
    }
    for (const to of f.to) {
      const j = index.get(to);
      if (j == null) continue;
      const [x1, y1] = L.cells[j];
      const trail = swarmTrail(fx0, fy0, x1, y1, hsl(hueOf(f.from), 70, 55), W, HT);
      if (trail && phase !== "start") {
        comb.child(div().id(`swarm-trail-${address}-${f.id}-${to}`).absolute().left(0).top(0).w(W).h(HT)
          .opacity(phase === "fly" ? 0.9 : 0).transition("opacity", phase === "fly" ? 200 : 1400).child(trail));
      }
      if (phase === "start" || phase === "fly") {
        const there = phase === "fly", sc = 1.5;
        const [px, py] = there ? [x1, y1] : [fx0, fy0];
        // Unseen till it sets off, so it never sits on its writer's bee as a second one.
        comb.child(div().id(`swarm-fly-${address}-${f.id}-${to}`).absolute().left(px - 10 * sc).top(py - 8 * sc - 6)
          .opacity(there ? 1 : 0).transition("opacity", 150)
          .transition("left", { duration: FLY, easing: "ease-in-out" }).transition("top", { duration: FLY, easing: "ease-out" })
          .child(bee(`swarm-flyer-${address}-${f.id}-${to}`, f.from, "working", sc)));
      }
    }
  }
  // What the newest post said, at the cell it reached (its first, for a post to several).
  const said = new Map();
  const newest = fx.filter((x) => x.f.kind !== "home" && (x.phase === "say" || x.phase === "fade")).pop();
  if (newest) said.set(newest.f.kind === "board" ? newest.f.from : newest.f.to[0], newest);
  for (const [n, { f, phase }] of said) {
    const j = index.get(n);
    if (j == null) continue;
    const [x, y] = L.cells[j];
    const text = f.text.replace(/^\s*(?:@[\w-]+[\s,]*)+/, "").replace(/^\[done\]\s*/i, "Done: ").replace(/\s+/g, " ").trim();
    const wb = 160, left = Math.max(2, Math.min(W - wb - 2, x - wb / 2));
    const el = v_flex().id(`swarm-say-${address}-${f.id}-${n}`).absolute().left(left).w(wb).px(9).py(6).rounded(8)
      .bg(t.front).border(1).border_color(alpha(hsl(hueOf(f.from), 60, 55), 0.8)).shadow_md()
      .opacity(phase === "say" ? 1 : 0).transition("opacity", FADE)
      .child(div().text_size(10).font_family(MONO).font_weight(600).text_color(nameColor(t, f.from)).child(f.from))
      .child(div().max_h(30).overflow_hidden().text_size(11).line_height("15px").text_color(t.foreground).child(text.length > 110 ? `${text.slice(0, 108)}…` : text));
    comb.child(y - H < 60 ? el.top(y + H - 10) : el.bottom(HT - (y - H) - 10));
  }
  return comb;
}

// A messenger's trail: a dotted arc from one cell to another.
function swarmTrail(x0, y0, x1, y1, color, w, h) {
  try {
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2 - 34;
    const path = PathBuilder.stroke(2).dash_array([1.5, 5]).move_to(x0, y0).curve_to(x1, y1, cx, cy).build();
    return globalThis.window.paint_path(path, color).absolute().left(0).top(0).w(w).h(h);
  } catch {
    return null;
  }
}

// The board: this run's posts, newest first, or only one member's (to and from it).
function swarmBoard(v, t, address, s, height) {
  const filter = v.swarmFilter.get(address);
  const shown = s.posts.filter((p) => !filter || p.agent === filter || p.to === "all" || p.to.includes(filter)).reverse();
  const head = h_flex().flex_none().gap(8).items_center().px(14).pt(9).pb(6).text_size(12).text_color(t.muted).min_w(0)
    .child(div().flex_none().font_weight(600).text_color(t.foreground).child("Board"))
    .child(div().flex_none().child(`${s.posts.length} post${s.posts.length === 1 ? "" : "s"}`))
    .when(Boolean(filter), (el) => el
      .child(div().flex_1().min_w(0).truncate().child(`· ${filter}${s.tasks[filter] ? `: ${s.tasks[filter]}` : ""}`))
      .child(div().id(`swarm-all-${address}`).flex_none().text_color(t.link).cursor_pointer().hover((st) => st.underline())
        .on_click((_e, cx) => { v.swarmFilter.delete(address); cx.notify(); }).child("Show all")));
  // The newest BOARD_PAGE, and as many more as asked for: a board of hundreds drawn whole
  // takes longer than Herdr lets a view draw.
  const limit = v.swarmMore.get(address) ?? BOARD_PAGE;
  const rows = shown.slice(0, limit).map((p) => {
    const key = `${address}-${p.seq}`, whole = v.swarmPosts.has(key);
    const to = p.to === "all" ? [div().text_size(10.5).font_family(MONO).px(5).rounded(4).bg(t.codeBg).text_color(t.muted).child("everyone")]
      : p.to.map((n) => div().text_size(10.5).font_family(MONO).px(5).rounded(4).bg(alpha(hsl(hueOf(n), 70, 55), 0.14)).text_color(nameColor(t, n)).child(n));
    // Its words, less the @names it opens with (its chips name them).
    const text = p.text.replace(/^\s*(?:@[\w-]+[\s,]*)+/, "").replace(/\s+/g, " ").trim();
    return h_flex().id(`swarm-post-${key}`).w_full().gap(10).items_start().px(14).py(6).cursor_pointer().hover((st) => st.bg(t.rowHover))
      .on_click((_e, cx) => { if (whole) v.swarmPosts.delete(key); else v.swarmPosts.add(key); cx.notify(); })
      .child(div().flex_none().pt(2).child(bee(`swarm-pbee-${key}`, p.agent, "still", 1.5)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().w_full().gap(6).items_center().min_w(0)
          .child(div().flex_none().text_size(11).font_family(MONO).font_weight(600).text_color(nameColor(t, p.agent)).child(p.agent))
          .when(to.length > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child("→")).children(to))
          .child(div().flex_1())
          .child(div().flex_none().text_size(10.5).font_family(MONO).text_color(t.muted)
            .child(`#${p.seq}${p.at ? ` · ${new Date(p.at).toTimeString().slice(0, 5)}` : ""}`)))
        .child(whole
          ? div().text_size(12.5).line_height("18px").text_color(t.foreground).child(TextView.markdown(`swarm-md-${key}`, p.text).selectable(true).on_link_click(openLink))
          : div().max_h(36).overflow_hidden().text_size(12.5).line_height("18px").text_color(t.foreground).child(text.length > 220 ? `${text.slice(0, 218)}…` : text)));
  });
  if (shown.length > limit) {
    rows.push(div().id(`swarm-more-${address}`).px(14).py(8).text_size(12).text_color(t.link).cursor_pointer().hover((st) => st.underline())
      .on_click((_e, cx) => { v.swarmMore.set(address, limit + BOARD_PAGE); cx.notify(); })
      .child(`Show ${Math.min(BOARD_PAGE, shown.length - limit)} earlier posts (${shown.length - limit} more)`));
  }
  return v_flex().id(`swarm-board-${address}`).flex_1().min_w(0).h(height).border_l(1).border_color(t.border)
    .child(head)
    .child(v_flex().id(`swarm-posts-${address}`).flex_1().min_h(0).overflow_y_scroll().pb(6)
      .children(rows.length ? rows : [div().px(14).py(10).text_size(12.5).text_color(t.muted).child(filter ? `Nothing to or from ${filter} yet.` : "Nothing posted yet.")]));
}

// A run of tool calls and reasoning: its chips in a row, and under them each open one's calls.
function toolRun(v, t, address, run) {
  const groups = [];
  for (const it of run) {
    if (it.kind === "tool" && it.status === "running") { groups.push({ kind: "running", calls: [it] }); continue; }
    const kind = toolKind(it);
    let g = groups.find((x) => x.kind === kind);
    if (!g) groups.push((g = { kind, calls: [] }));
    g.calls.push(it);
  }
  const keyOf = (g) => `${address}-${run[0].index}-${g.kind}-${g.calls[0].index}`;
  return v_flex().w_full().gap(6)
    .child(h_flex().flex_wrap().gap(6).children(groups.map((g) => chip(v, t, keyOf(g), g))))
    .children(groups.filter((g) => v.open.has(keyOf(g))).map((g) => calls(v, t, address, g)));
}

function note(t, it, i) {
  return h_flex().id(`note-${i}`).w_full().justify_center().py(2).text_size(11.5).text_color(t.muted)
    .child(inline(t, `note-${i}`, it.text, { codeSize: 10.5, lineHeight: 16 }));
}

// The agent at work: three faint dots in a reply bubble, darkening one after another.
// Each dot is the same glyph twice: a faint one, and over it a dark one whose frames show
// it on that dot's step only. All frames share herdr's clock, so the steps stay in order.
const DOT_STEPS = [["●", " ", " "], [" ", "●", " "], [" ", " ", "●"]];
function typing(t) {
  const dot = (steps, i) => div().id(`chat-dot-${i}`).relative().w(10).h(16).text_size(10).line_height("16px")
    .child(div().w_full().text_center().text_color(t.fade(0.3)).child("●"))
    .child(div().absolute().inset(0).text_center().text_color(t.fade(0.85)).frames(steps, 300));
  return h_flex().w_full().justify_start()
    .child(h_flex().id("chat-typing").h(38).px(15).gap(2).items_center().rounded(RADIUS).bg(bubble(t))
      .children(DOT_STEPS.map(dot)));
}

function messages(v, t, address, feed) {
  const out = [];
  if (feed.cut) out.push(h_flex().w_full().justify_center().py(2).text_size(11).text_color(t.fade(0.7)).child("Earlier messages are in the terminal's session."));
  let last = 0;
  let run = [];
  const fold = () => { if (run.length) out.push(toolRun(v, t, address, run)); run = []; };
  feed.items.forEach((it, i) => {
    if (it.kind === "tool" || it.kind === "thinking") { run.push({ ...it, index: i }); return; }
    fold();
    if (it.at && it.at - last > GAP) out.push(stamp(t, it.at, i));
    if (it.at) last = it.at;
    if (it.kind === "user") out.push(userMessage(t, it));
    else if (it.kind === "text") out.push(reply(v, t, `${address}-${i}`, it));
    else out.push(note(t, it, i));
  });
  fold();
  return out;
}

// Your messages on their way: sent ones the session doesn't have yet, then ones waiting to
// go. Each shows as sent, as a moment later it almost always is, and as queued (faded, a
// line under it) only once it is: while the agent isn't ready for it, or when it went in
// while the agent was at work and the agent still hasn't taken it in HELD_AFTER later. An
// agent takes most at once or at its next step, so they never show as queued. One in
// Grok's queue shows there instead (see queueList).
function outgoing(v, t, address, feed, name, kind) {
  // Ready as flush goes by it: herdr-core's word, in which a failed agent is at its prompt
  // (herdr's agent list calls it blocked).
  const state = liveState(address);
  const working = state === "working", ready = READY.has(state);
  const now = Date.now();
  // It has landed once the session has a message from you with its words in it (spacing
  // aside, wherever the agent put them). One the agent holds while it works stays until it
  // takes it in, however long that is, and a minute after it stops working. One to an agent
  // that keeps what it hasn't taken (Antigravity) stays till it lands, however long, and
  // shows as not sent, with Retry, once it is (see unsent).
  const words = (x) => x.replace(/\s+/g, " ").trim();
  const sent = (v.pending.get(address) ?? []).filter((m) => {
    if (working) m.workAt = now;
    return (m.keep || now - Math.max(m.at, m.workAt ?? 0) < 60_000)
      && !feed?.items.some((it) => it.kind === "user" && it.at >= m.at - 5000 && words(it.text).includes(words(m.text).slice(0, 40)));
  });
  v.pending.set(address, sent);
  const queued = v.queue.get(address) ?? [];
  const held = (m) => m.held && now - m.at >= HELD_AFTER;
  for (const m of sent) if (held(m)) m.heldShown = true;
  const line = (m) => !working ? ["Queued"] : m.nudged ? ["Sending now…"]
    : ["Queued", ...(KINDS[kind].sendNow ? [{ label: "Send now", run: (cx) => sendNow(v, address, kind, cx) }] : [])];
  const rows = KINDS[kind].queue ? v.agentQueues.get(address)?.rows ?? [] : [];
  const listed = (m) => rows.some((r) => words(r.text).includes(words(m.text.split("\n")[0]).slice(0, 30)));
  return [
    ...sent.filter((m) => !(working && listed(m))).map((m) => (unsent(v, address, m)
      ? userMessage(t, m, true, "Not sent", { label: "Retry", run: (cx) => retry(v, address, m, cx) }, t.word.error)
      : held(m) ? userMessage(t, m, true, ...line(m)) : userMessage(t, m))),
    ...queued.map((m) => (ready ? userMessage(t, m) : userMessage(t, m, true, `Queued until ${name} is ready`))),
  ];
}

// Whether a message to an agent that keeps what it hasn't taken in the chat (KINDS'
// keepUnsent) wasn't sent: hc couldn't send it, or the agent has been at its prompt for
// UNSENT_AFTER since it went in, or since the agent was last away from its prompt (busyAt,
// see tick), and its session, read since, doesn't have it. At work, the agent may hold it
// till its step ends. Once not sent it stays so, till its session shows it (see outgoing)
// or you retry it.
function unsent(v, address, m) {
  if (m.failed || m.unsent) return true;
  const feed = v.feeds.get(address);
  if (!m.keep || !feed?.loaded || !AT_PROMPT.has(liveState(address))) return false;
  return (m.unsent = feed.readAt - Math.max(m.at, m.busyAt ?? 0) >= UNSENT_AFTER);
}

// Retry on a message that wasn't sent: it goes again as one you just sent does (see send),
// its words taken out of the agent's input first if they're there (see takeDraft).
function retry(v, address, m, cx) {
  v.pending.set(address, (v.pending.get(address) ?? []).filter((x) => x !== m));
  const q = v.queue.get(address) ?? [];
  q.push({ text: m.text, at: Date.now(), tries: 0, keep: true });
  v.queue.set(address, q);
  flush(v, address, cx);
  cx.notify();
}

// Messages to an agent that keeps what it hasn't taken (Antigravity), its session not showing
// them yet (on their way, not sent, or queued), saved as they change, so reloading the chat
// (installing it, say) loses none. They come back as gone in, never to go again by
// themselves: one going in as the chat stopped may have gone. A queued one, which may not
// have, comes back as not sent. Each then lands or shows as not sent (see unsent). A day
// on, one is let go: the agent it was for is long gone.
function saveUnsent(v) {
  const out = {};
  for (const address of new Set([...v.pending.keys(), ...v.queue.keys()])) {
    const ms = [
      ...(v.pending.get(address) ?? []).filter((m) => m.keep).map((m) => ({ text: m.text, at: m.at, failed: Boolean(m.failed) })),
      ...(v.queue.get(address) ?? []).filter((m) => m.keep && !COMMAND.test(m.text)).map((m) => ({ text: m.text, at: m.at, failed: true })),
    ];
    if (ms.length) out[address] = ms;
  }
  const json = JSON.stringify(out);
  if (json === v.unsentSaved) return;
  v.unsentSaved = json;
  try { localStorage.setItem(UNSENT_KEY, json); } catch {}
}

function restoreUnsent(v) {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(UNSENT_KEY) ?? "null"); } catch {}
  const now = Date.now();
  for (const [address, ms] of Object.entries(saved && typeof saved === "object" ? saved : {})) {
    const back = (Array.isArray(ms) ? ms : []).filter((m) => typeof m?.text === "string" && now - Number(m.at) < 86_400_000)
      .map((m) => ({ text: m.text, at: Number(m.at), keep: true, failed: Boolean(m.failed) }));
    if (back.length) v.pending.set(address, back);
  }
}

// The agent loading: a spinner and a line, in the middle.
function loading(t, text) {
  return h_flex().id("chat-loading").w_full().justify_center().gap(6).items_center().py(6).text_size(12).text_color(t.muted)
    .child(svg(ICON_LOADER).size(13).flex_none().text_color(t.muted).spin(900))
    .child(div().child(text));
}

// What the agent is asking, as a card above the reply box: its question (text you can
// select and copy), a button for each option (the one under its cursor marked), and Cancel
// when Esc cancels. A pill in the sidebar's state color says it's waiting. Once answered, it waits for the prompt to go.
// A question counting down to going on without you says so, with Stay (its "any key").
function dialogCard(v, t, address, name, dialog, status) {
  const sent = v.answered.get(address)?.key === promptKey(dialog);
  const busy = v.answering.has(address) || sent;
  const [title, ...rest] = (dialog.question || `${name} is asking`).split("\n");
  // The sidebar's state: red "Blocked" for an approval, purple "Needs you" for the rest.
  const state = status === "blocked" ? stateOf("blocked", true, reportOf(address)) : "needs";
  const pillColor = t.word[state] ?? t.word.needs;
  const auto = !sent && dialog.auto != null;
  const note = sent ? "Answer sent. Waiting for the agent."
    : v.changed.has(address) ? "It changed on screen. Here is what it shows now."
    : auto ? `Auto-continues in ${dialog.auto}s.` : null;
  const button = (id, label, onClick) => div().id(`ask-${address}-${id}`).flex_none().px(8).py(3).rounded(RADIUS).text_size(12).text_color(t.muted)
    .opacity(busy ? 0.6 : 1)
    .when(!busy, (b) => b.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(onClick))
    .child(label);
  return v_flex().id(`ask-${address}`).w_full().px(14).py(12).gap(10).rounded(RADIUS).bg(t.front).border(1).border_color(t.border)
    .child(h_flex().gap(8).items_start()
      .child(div().flex_1().min_w(0).text_size(13.5).font_weight(600).text_color(t.foreground)
        .child(copyable(`ask-${address}-title`, title).font_weight(600).line_height("19px")))
      .child(h_flex().flex_none().gap(5).items_center().px(8).py(2).rounded(RADIUS).bg(alpha(pillColor, 0.12))
        .text_size(11).font_weight(500).text_color(pillColor)
        .child(div().size(6).rounded_full().bg(pillColor).loop("opacity", { from: 0.35, to: 1, period: 1600, easing: "ease-in-out" }))
        .child(div().child(STATE[state]))))
    .when(rest.length > 0, (el) => el.child(div().text_size(12.5).line_height("18px").text_color(t.muted)
      .child(copyable(`ask-${address}-q`, rest.join("\n")).line_height("18px"))))
    .child(v_flex().gap(6).opacity(busy ? 0.6 : 1).children(dialog.options.map((o, i) => h_flex().id(`ask-${address}-${i}`).px(12).py(8).gap(10).items_start().rounded(RADIUS)
      .border(1).border_color(i === dialog.selected ? alpha(t.blue, 0.55) : t.border)
      .when(!busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => answer(v, address, dialog, i, cx)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().text_size(13).text_color(t.foreground).child(o.label))
        .when(Boolean(o.detail), (el) => el.child(div().text_size(11.5).text_color(t.muted).child(o.detail)))
        .when(o.free, (el) => el.child(div().text_size(11.5).text_color(t.muted).child("Then type your answer below.")))))))
    .when(Boolean(note) || dialog.esc, (el) => el.child(h_flex().gap(8).items_center()
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.muted).child(note ?? ""))
      .when(auto, (row) => row.child(button("stay", "Stay", (_e, cx) => stay(v, address, cx))))
      .when(dialog.esc, (row) => row.child(button("esc", "Cancel", (_e, cx) => answer(v, address, dialog, "esc", cx))))));
}

// A question the chat can't read as a menu (a yes/no line, a field): the agent's last
// lines (to select and copy), its arrow, Enter and Esc keys, and the composer types your
// answer into it.
function screenCard(v, t, address, name, tail) {
  const busy = v.answering.has(address);
  const key = (label, keys) => div().id(`key-${address}-${label}`).px(10).py(4).rounded(RADIUS).border(1).border_color(t.border)
    .text_size(12).text_color(t.foreground)
    .when(!busy, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => press(v, address, keys, cx)))
    .child(label);
  return v_flex().id(`asking-${address}`).w_full().px(14).py(12).gap(10).rounded(RADIUS).bg(t.front).border(1).border_color(t.border)
    .child(div().text_size(13.5).font_weight(600).text_color(t.foreground).child(`${name} is waiting for an answer`))
    .when(Boolean(tail), (el) => el.child(div().px(8).py(6).rounded(RADIUS).bg(t.canvas).border(1).border_color(t.border)
      .font_family(MONO).text_size(11).line_height("16px").text_color(t.muted)
      .child(screenText(`asking-${address}-tail`, tail).font_family(MONO).line_height("16px"))))
    .child(h_flex().gap(6).items_center()
      .child(key("↑", ["up"])).child(key("↓", ["down"])).child(key("Enter", ["enter"])).child(key("Esc", ["esc"]))
      .child(div().ml(6).text_size(11.5).text_color(t.muted).child("or type your answer below")));
}

// The conversation scrolls in a viewport of its own, kept on the newest message: it rests
// on its bottom edge and the wheel lifts it. Short chats sit at the top, as Grok Bot's do.
// While you read back, new messages don't move what you're reading, and "Latest" brings you
// down again, as ⌘↓ does (⌘↑ goes to the top). While you read back, and as a chip opens or
// closes, the content holds its top edge, so what's on screen stays put (on its bottom edge,
// it would jump for a frame, until its new height came back).
// Switching agents, the chat starts from the height the agent's conversation had when you
// left it: with none, it would sit at the top for a frame, oldest messages showing, then drop
// to the newest. A conversation not yet measured stays hidden for that first frame. It comes
// back scrolled where you left it, holding its top edge as it takes in what came meanwhile.
function viewport(v, t, address, body) {
  if (v.viewOf !== address) {
    if (v.viewOf) v.views.set(v.viewOf, { height: v.contentH, lift: v.lift });
    v.viewOf = address;
    const was = v.views.get(address);
    v.lift = was?.lift ?? 0;
    v.contentH = was?.height ?? 0;
  }
  const room = Math.max(0, v.contentH - v.viewH);
  v.lift = Math.min(v.lift, room);
  const fits = !v.viewH || v.contentH <= v.viewH;
  const keep = v.lift > 0 || Date.now() - (v.keepAt ?? 0) < HOLD;
  const content = v_flex()
    .id(`chat-content-${address}`)
    .absolute()
    .left(0)
    .right(0)
    .when(fits, (el) => el.top(0))
    .when(!fits && keep, (el) => el.top(v.viewH + v.lift - v.contentH))
    .when(!fits && !keep, (el) => el.bottom(0))
    .when(!v.contentH, (el) => el.opacity(0))
    .items_center()
    .px(24)
    .pt(14)
    .pb(18)
    .on_size_change((size, cx) => {
      if (size.height === v.contentH) return;
      // The same top edge at the new height: the top when it fit, else where it was.
      if (keep && v.contentH) {
        const top = v.contentH <= v.viewH ? 0 : v.viewH + v.lift - v.contentH;
        v.lift = Math.max(0, top - v.viewH + size.height);
      }
      v.contentH = size.height;
      cx.notify();
    })
    .child(v_flex().w_full().max_w(COLUMN).gap(10).children(body));
  const thumb = fits ? [] : (() => {
    const h = Math.max(28, (v.viewH * v.viewH) / v.contentH);
    const top = (v.viewH - h) * (1 - v.lift / room);
    return [div().absolute().right(3).top(top).w(5).h(h).rounded_full().bg(t.fade(0.28))];
  })();
  const latest = v.lift > 80 ? [h_flex().absolute().bottom(12).left(0).right(0).justify_center()
    .child(h_flex().id("chat-latest").gap(5).items_center().px(12).py(5).rounded(RADIUS).bg(t.front).border(1).border_color(t.border)
      .shadow_sm().text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { v.lift = 0; cx.notify(); })
      .child(div().child("↓"))
      .child(div().child("Latest")))] : [];
  return div()
    .id(`chat-view-${address}`)
    .relative()
    .flex_1()
    .min_h(0)
    .overflow_hidden()
    .on_size_change((size, cx) => {
      if (size.height === v.viewH) return;
      v.viewH = size.height;
      cx.notify();
    })
    .on_scroll_wheel((e, cx) => {
      if (fits) return;
      const next = Math.max(0, Math.min(room, v.lift + e.delta.y));
      if (next === v.lift) return;
      v.lift = next;
      cx.notify();
    })
    .child(content)
    .children([...thumb, ...latest]);
}

function sendButton(v, t, address, ready) {
  return div().id(`send-${address}`).size(30).flex_none().flex().items_center().justify_center().rounded(RADIUS)
    .bg(ready ? t.solid : t.fade(0.16))
    .when(ready, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88))
      .on_click((_e, cx) => send(v, address, v.inputs.get(address)?.value() ?? "", cx)))
    .child(icon("arrow-up", 16, ready ? t.solid_foreground : t.fade(0.8)));
}

// Said at the end of dictation from the microphone, it sends what's before it, as Enter would
// (any case, with the stops and commas the Mac puts in).
const SAY_SEND = /(?:^|[\s,]+)make it so[\s.,;:!?]*$/i;

// SAY_SEND at the end of dictation from the microphone: the dictation stopped, with the box
// still focused, so the Mac puts its words in for good (they'd go on into the emptied box,
// and stopping it in a blurred box leaves it stuck on); then what's before SAY_SEND sent,
// if it's still at the end.
function saidSend(v, address, cx) {
  const st = v.inputs.get(address);
  v.dictating.delete(address);
  cx.spawn(async (cx) => {
    const r = await dictation("stop");
    const text = st.value();
    if (SAY_SEND.test(text)) {
      if (text.replace(SAY_SEND, "").trim()) send(v, address, text.replace(SAY_SEND, ""), cx);
      else { st.set_value(""); v.typed.set(address, ""); }
    }
    cx.notify();
    dictationTrouble(r, "Couldn't stop dictation");
  });
}

// Starts or stops the Mac's dictation with Herdr's Edit menu, as you would (System Events, so
// Herdr needs Accessibility in Privacy & Security). The menu shows "Start Dictation…" till
// dictation is turned on, "Start Dictation" after, and "Stop Dictation" while it's on. Where
// it's on, it's stopped first, and the menu watched till it says so (2s at most); a start
// then chooses Start. Its stdout is "started", "stopped", or "stuck" where the menu still
// says Stop.
function dictation(mode) {
  return exec("osascript", ["-e", "on run argv",
    "-e", 'tell application "System Events" to tell process "Herdr"',
    "-e", 'set e to menu "Edit" of menu bar item "Edit" of menu bar 1',
    "-e", 'if name of (first menu item of e whose name contains "Dictation") starts with "Stop" then',
    "-e", 'click (first menu item of e whose name contains "Dictation")',
    "-e", "repeat 20 times",
    "-e", "delay 0.1",
    "-e", 'if name of (first menu item of e whose name contains "Dictation") does not start with "Stop" then exit repeat',
    "-e", "end repeat",
    "-e", 'if name of (first menu item of e whose name contains "Dictation") starts with "Stop" then return "stuck"',
    "-e", "end if",
    "-e", 'if item 1 of argv is "stop" then return "stopped"',
    "-e", 'click (first menu item of e whose name contains "Dictation")',
    "-e", 'return "started"',
    "-e", "end tell", "-e", "end run", mode])
    .catch((err) => ({ code: 1, stderr: String(err), stdout: "" }));
}

// What went wrong with dictation (see dictation), if anything.
function dictationTrouble(r, title) {
  if (r.code !== 0) notify({ title, body: (r.stderr || r.stdout).trim().split("\n").pop() || `osascript exited ${r.code}`, level: "error" });
  else if (r.stdout.trim() === "stuck") notify({ title: "Dictation is stuck on", body: "Herdr's Edit menu still says Stop Dictation after choosing it. Switch to another app and back, or restart Herdr, then try again.", level: "error" });
}

// The Mac's dictation into the reply box, focused for it; the microphone again stops it.
function micButton(v, t, address) {
  return div().id(`mic-${address}`).size(30).flex_none().flex().items_center().justify_center().rounded(RADIUS)
    .cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Dictate (say \"make it so\" to send)")
    .on_click((_e, cx) => {
      if (v.dictating.delete(address)) {
        cx.notify();
        cx.spawn(async () => dictationTrouble(await dictation("stop"), "Couldn't stop dictation"));
        return;
      }
      v.inputs.get(address)?.focus();
      v.dictating.add(address);
      cx.notify();
      cx.spawn(async (cx) => {
        const r = await dictation("start");
        if (r.code === 0 && r.stdout.trim() === "started") return;
        v.dictating.delete(address);
        cx.notify();
        dictationTrouble(r, "Couldn't start dictation");
      });
    })
    .child(icon("mic", 16));
}

function stopButton(v, t, address, kind) {
  return div().id(`stop-${address}`).size(30).flex_none().flex().items_center().justify_center().rounded(RADIUS)
    .bg(t.foreground).cursor_pointer().hover((s) => s.opacity(0.85)).tooltip("Stop")
    .on_click((_e, cx) => stop(v, address, kind, cx))
    .child(div().size(10).rounded(1).bg(t.front));
}

// The conversation of an agent that just moved folders, for the agent that took its place
// in the same tab (see move): it shows at once, and the new agent goes on in the same file.
function carried(v, target) {
  const m = v.moved;
  return m && m.tab === target.p.tab && m.feed.kind === target.kind && Date.now() - m.at < 60_000 ? m.feed : null;
}

// Moves the agent to another folder, keeping its conversation: you pick the folder, and
// its CLI goes on there, resuming its session, in the same tab (a new terminal beside the
// old one, which then closes). Every CLI keeps writing the session's file where it was, so
// the chat reads on in the same file.
function move(v, target, cx) {
  const { address, kind, p } = target;
  cx.spawn(async () => {
    const folder = await pickFolder({ prompt: "Work here" });
    if (!folder || folder === p.cwd) return;
    const feed = v.feeds.get(address);
    v.moved = feed ? { tab: p.tab, feed, at: Date.now() } : null;
    run("pane.focus", { pane: p.pane });
    run("terminal.open", { argv: KINDS[kind].resume(KINDS[kind].session(feed?.path)), folder, place: "right" });
    run("pane.close", { pane: p.pane });
  });
}

// Where the agent works, under the composer: a folder icon and the folder's name, its full
// path on hover; a click moves the agent to another folder (move), between turns. The
// tooltip sits on a wrapper, since a tooltip takes the pointer from the element it's on.
function folderChip(v, t, target) {
  const { address, p } = target;
  const cwd = p.cwd;
  const name = !cwd ? "" : cwd === home() ? "~" : cwd.replace(/\/+$/, "").split("/").pop();
  const movable = target.ready && p.status !== "working" && !target.sub;
  const chip = h_flex().id(`folder-${address}`).gap(5).items_center().px(5).py(2).ml(-5).rounded(RADIUS)
    .when(movable, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => move(v, target, cx)))
    .child(icon("folder", 12))
    .child(div().truncate().child(name));
  return div().id(`folder-tip-${address}`).flex_none().min_w(0).tooltip(cwd ?? "").child(chip);
}

// Grok Bot's composer: a field at the foot of the conversation, with Whitby's send button
// (a message to an agent that isn't ready yet is queued); while the agent answers and
// you've typed nothing, the button stops it.
function composerArea(v, t, target, answering) {
  const { address, p } = target;
  const st = v.inputs.get(address);
  const ready = Boolean((v.typed.get(address) ?? "").trim());
  return v_flex()
    .id(`composer-${address}`)
    .flex_none()
    .items_center()
    .px(24)
    .pt(4)
    .pb(12)
    .child(h_flex().w_full().max_w(COLUMN).items_end().gap(6).pl(14).pr(6).py(6).rounded(RADIUS)
      .bg(t.front).border(1).border_color(t.border).shadow_xs()
      // The textarea's own placeholder takes the theme's muted color, as dark as text; so
      // "Message Claude" is drawn underneath in Whitby's placeholder grey, seen through the
      // textarea while it's empty.
      .child(div().relative().flex_1().min_w(0)
        .when(slashShown(v, address), (el) => el.key_context("WhitbySlash"))
        .when(recalling(v, address), (el) => el.key_context("WhitbyRecall"))
        .on_action("whitby_recall_up", (_e, cx) => recall(v, address, "up", cx))
        .on_action("whitby_recall_down", (_e, cx) => recall(v, address, "down", cx))
        .on_action("whitby_slash_up", (_e, cx) => moveSlash(v, address, "up", cx))
        .on_action("whitby_slash_down", (_e, cx) => moveSlash(v, address, "down", cx))
        .on_action("whitby_slash_tab", (_e, cx) => takeSlash(v, address, v.slash.get(address)?.rows.find((r) => r.picked)?.name, cx))
        .when(!(v.typed.get(address) ?? "") && !v.dictating.has(address), (el) => el.child(div().absolute().top(0).left(0).right(0).py(5).truncate()
          .text_size(13.5).text_color(t.placeholder).child(answeringByText(v, address) ? "Type your answer" : `Message ${KINDS[target.kind].name}`)))
        .child(st ? Textarea.new(st).w_full().py(5).bg(alpha(t.front, 0)).text_size(13.5).text_color(t.foreground) : div().h(30)))
      .child(micButton(v, t, address))
      .child(answering && !ready ? stopButton(v, t, address, target.kind) : sendButton(v, t, address, ready)))
    .child(h_flex().w_full().max_w(COLUMN).mt(6).px(14).gap(12).items_center().justify_between().text_size(10.5).text_color(t.fade(0.85))
      .child(folderChip(v, t, target))
      .child(div().flex_none().child(slashShown(v, address) ? "↑↓ pick  ·  ⇥ complete  ·  ⏎ run" : "⏎ send  ·  ⇧⏎ new line")));
}

// The shown agent with its status as Whitby takes it (see seenStatus).
function seenTarget(target) {
  const status = target && seenStatus(target.p.status, target.address);
  return !target || status === target.p.status ? target : { ...target, p: { ...target.p, status }, ready: READY.has(status) };
}

export function chat(v) {
  const t = palette();
  const target = seenTarget(chatTarget());
  const frame = v_flex().id("whitby-chat").size_full().min_h(0).bg(t.background);
  if (!target) return frame;
  const { address, p } = target;
  const feed = v.feeds.get(address) ?? carried(v, target);
  const name = KINDS[target.kind].name;
  const said = feed?.items.length ? messages(v, t, address, feed) : [];
  const going = outgoing(v, t, address, feed, name, target.kind);
  // The chat stays put whatever the agent does. Below the conversation: a spinner while the
  // agent starts or its session loads, a line when it waits on its terminal (a question or
  // an approval), the dots while it answers (a spinner while it compacts its context:
  // Claude Code does that on its own, even idle; a note while its turn is over but it waits
  // on subagents it left running). An agent at work before anyone has said
  // anything to it is still starting (Codex reports working while it sets up).
  // Anything said or done (or earlier messages the chat didn't load) means it has started.
  const asked = Boolean(going.length) || Boolean(feed?.cut) || Boolean(feed?.items.some((it) => it.kind === "user" || it.kind === "text" || it.kind === "tool"));
  const starting = !p.status || (p.status === "working" && !asked);
  // A question the agent shows in its terminal, read off its screen, shows at the foot of the
  // conversation, just above the reply box, to answer, whenever the chat shows (also on coming
  // back from the terminal). It scrolls with the conversation, so a long one can be read.
  const screen = !READY.has(p.status) ? v.screens.get(address) : null;
  const held = !READY.has(p.status) ? v.answered.get(address)?.dialog : null;
  const card = v.freeText.has(address) ? null
    : screen?.dialog ? dialogCard(v, t, address, name, screen.dialog, p.status)
    : held ? dialogCard(v, t, address, name, held, p.status)
    : p.status === "blocked" && screen?.readAt ? screenCard(v, t, address, name, screen.tail)
    : null;
  const tail = card ? []
    : starting || p.status === "blocked" ? [loading(t, starting ? `Starting ${name}…` : `${name} is asking something…`)]
    : !feed?.loaded ? [loading(t, "Loading the conversation…")]
    : p.status === "working" ? [feed?.compacting || v.compacting.get(address)?.on ? loading(t, "Compacting context…")
      : feed?.waitingOn ? note(t, { text: feed.swarm?.members?.length ? "Waiting on the swarm" : `Waiting for ${feed.waitingOn} background agent${feed.waitingOn === 1 ? "" : "s"} to finish` }, "waiting")
      : typing(t)] : [];
  const quiet = feed?.loaded && !said.length && !going.length && !tail.length && !card;
  const empty = quiet ? [h_flex().w_full().justify_center().pt(40).text_size(12.5).text_color(t.muted)
    .child(feed.path ? "Nothing said yet." : `No conversation yet. Send ${name} a message.`)] : [];
  const body = [...said, ...empty, ...going, ...tail, ...(card ? [card] : [])];
  const swarm = swarmPanel(v, t, address, feed);
  const work = workList(v, t, address, feed);
  const queue = KINDS[target.kind].queue ? queueList(v, t, address) : null;
  const working = p.status === "working" && !starting;
  return frame
    .key_context("WhitbyChat")
    .on_action("whitby_chat_top", (_e, cx) => { v.lift = Math.max(0, v.contentH - v.viewH); cx.notify(); })
    .on_action("whitby_chat_bottom", (_e, cx) => { v.lift = 0; cx.notify(); })
    .on_action("whitby_chat_stop", (_e, cx) => { if (working) stop(v, address, target.kind, cx); })
    .track_focus(v.chatFocus)
    .on_key_down((e, cx) => typeIntoComposer(v, address, e, cx))
    .child(viewport(v, t, address, body))
    .when(Boolean(swarm), (el) => el.child(v_flex().id(`swarming-${address}`).flex_none().items_center().px(24).pt(6)
      .child(div().w_full().max_w(COLUMN).child(swarm))))
    .when(Boolean(work), (el) => el.child(v_flex().id(`working-${address}`).flex_none().items_center().px(24).pt(6)
      .child(div().w_full().max_w(COLUMN).child(work))))
    .when(Boolean(queue), (el) => el.child(v_flex().id(`queued-${address}`).flex_none().items_center().px(24).pt(6)
      .child(div().w_full().max_w(COLUMN).child(queue))))
    .when(slashShown(v, address), (el) => el.child(v_flex().id(`slash-${address}`).flex_none().items_center().px(24).pt(6)
      .child(div().w_full().max_w(COLUMN).child(slashMenu(v, t, address)))))
    .child(composerArea(v, t, target, working));
}
