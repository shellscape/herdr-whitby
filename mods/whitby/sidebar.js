// Whitby's project sidebar (src/ui/sidebar_view.rs, collapsible.rs): a filter row,
// then each space as a project with a folding header and Agents and Terminals
// sections. A row is a tab: agent tabs under Agents, plain shells under Terminals.

import { div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, panes, terminals, focused, run, openOverlay, window, exec, layout } from "herdr";
import { ICON, palette, alpha, icon, lead, tabTitle, subCount, helperCount, children, subStatus, stateOf, stateWithAsking, askingOf, reportOf, isUnread, markRead, childTitle, sampleStats, badges, cpuText, memText, SHOW, swarmingOf } from "./kit.js";
import { showChat, showTabView, listenForView } from "./chat.js";

const SECTIONS = [
  { id: "agents", label: "AGENTS", icon: "sparkles", add: "Add agent" },
  { id: "terminals", label: "TERMINALS", icon: "square-terminal", add: "Add terminal" },
];

// Row geometry, for the one selection bar that slides between rows.
const ROW = 28, HEADER = 42, SECTION_GAP = 7, BODY_PAD = 5.25;

// The sidebar's extra left inset, on top of each row's own padding. Backgrounds and the
// selection bar still run to the edge.
const PAD = 8;

// Dragging a row: how far a press moves before it lifts the row, how long the rows it
// passes take to slide aside, and how long the lifted row takes to settle on release.
const DRAG_START = 4, SLIDE = 150, SETTLE = 140;

export function initSidebar(v, cx) {
  sampleStats(v, cx);
  listenForView(cx);
  v.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]"));
  v.filter = "";
  v.hover = null;
  v.hoverRow = null;
  v.hoverProject = null;
  // A row being dragged and the press that may start it (see press), each tab row's place
  // as last drawn, and the order a drop gave a space until Herdr reports it (see ordered).
  v.drag = null;
  v.press = null;
  v.geo = new Map();
  v.order = new Map();
  v.input = InputState.new({ placeholder: "Filter Projects" });
  v.input.on("change", (_e, cx) => {
    v.filter = v.input.value().trim().toLowerCase();
    cx.notify();
  });
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// With no spaces, the work area shows Whitby's Projects page (the "home" block)
// instead of herdr's empty pane; the first space brings the agent view back.
function showHome(v, empty) {
  const want = empty ? "home" : "agent";
  const stack = find(layout(), "work");
  if (!stack || stack.active === want) { v.homeAsked = null; return; }
  if (v.homeAsked === want) return;
  v.homeAsked = want;
  run("layout.select", { stack: "work", child: want });
}

function toggle(v, key, cx) {
  v.folded.has(key) ? v.folded.delete(key) : v.folded.add(key);
  localStorage.setItem("folded", JSON.stringify([...v.folded]));
  cx.notify();
}

function select(space, tab) {
  // In Whitby Chat, the tab's view (chat or terminal) is set first, so it shows at once.
  showTabView(tab ?? space.tabs.find((t) => t.active));
  if (!space.active) run("space.select", { id: space.id });
  if (tab) run("tab.select", { id: tab.id });
}

// Shows a terminal in its tab's lead pane, in place of the pane's own; the pane's own
// terminal (or none) brings it back. Sub-agents open here, not in a peek over the tab.
function show(space, tab, lead, terminal) {
  select(space, tab);
  if (!lead) return;
  run("terminal.show", terminal && terminal !== lead.terminal ? { terminal, pane: lead.pane } : { pane: lead.pane });
}

function add(space, section) {
  if (!space.active) run("space.select", { id: space.id });
  if (section.id === "terminals") run("tab.new", { space: space.id });
  else openOverlay({ mod: "new-menu", kind: "popup", width: 250, height: 512 });
}

// Where a space is now: its first terminal's folder, else where it was made.
function place(space, all) {
  const tabs = new Set(space.tabs.map((tab) => tab.id));
  return all.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || space.folder;
}

// A tab is an agent's when its agent reports a status, or when Whitby Chat found it asking
// something before it did (see askingOf).
const isAgent = (tab, all) => Boolean(tab.status) || Boolean(askingOf(lead(tab, all)?.terminal));

// Status dots, 7px in soft colors: green while running, blue when done, grey when idle,
// light grey when stopped, solid red on an error; working (green), blocked (red) and
// needs you (purple) pulse, slowly.
const PULSE = new Set(["working", "blocked", "needs"]);
export function statusMark(t, state) {
  // Up a pixel: centered on the row, a dot reads low beside a title's capitals.
  const dot = div().size(7).flex_none().rounded_full().relative().top(-1).bg(t.dot[state] ?? t.dot.stopped);
  return PULSE.has(state) ? dot.loop("opacity", { from: 0.35, to: 1, period: 1600, easing: "ease-in-out" }) : dot;
}

// Whitby's own one-color outlines for agents whose herdr icon doesn't fit beside the others
// (Antigravity's is in colour): by herdr's program key, or by the name the agent reports
// (herdr's table doesn't know Grok's "grok-build", so it would get the generic agent icon).
const GLYPHS = { claude: ICON("clawd"), codex: ICON("codex"), "grok-build": "icons/grok.svg", antigravity: ICON("antigravity") };

// A row's leading column, the width of the section's fold arrow and right under it: an
// agent's icon (Whitby's own, else herdr's: a one-color glyph or a picture), at 20%
// opacity unless its pane has the focus. Empty for a shell, so every row lines up.
// Centered on the row, as the selection bar is.
function agentIcon(p, on) {
  const prog = p?.program;
  const own = GLYPHS[prog?.key] ?? GLYPHS[p?.app];
  const glyph = own ? svg(own).size(16)
    : prog?.icon ? (prog.tint ? svg(prog.icon).size(16) : image(prog.icon).w(16).h(16)) : null;
  // At rest it's faint: 20% in light; in dark, about Zed One Dark's icon.disabled.
  return h_flex().w(21).flex_none().justify_center().items_center().opacity(on ? 1 : palette().dark ? 0.75 : 0.2)
    .when(Boolean(glyph), (el) => el.child(glyph.flex_none()));
}

// Each level of sub-agents starts under its parent's title: past the 14px mark and its gap.
const NEST = 14 + 5.25;

// Whitby's resource badges on a row or a project header: 10px, muted.
// A list, so a row with nothing to show gets no element (and no gap) at all. On a row
// (given its id and figures), hovering shows both its CPU and memory.
function stats(t, list, id, stat) {
  if (!list.length) return [];
  const el = id ? h_flex().id(`stats-${id}`).tooltip(`CPU ${cpuText(stat.cpu)} · Memory ${memText(stat.mem)}`) : h_flex();
  return [el.flex_none().gap(4).text_size(10).text_color(t.muted).children(list.map((b) => div().child(b)))];
}

// "+N" on a row while its agent reports subagents of its own running (see helperCount),
// in the badges' style, before them.
function helpers(t, id, n) {
  return n ? [div().id(`helpers-${id}`).flex_none().text_size(10).text_color(t.muted)
    .tooltip(`${n} ${n === 1 ? "subagent" : "subagents"} running`).child(`+${n}`)] : [];
}

// Every terminal a space runs: its panes' and the sub-agents under them.
function spaceTerminals(space, all, ts) {
  const tabs = new Set(space.tabs.map((tab) => tab.id));
  const under = (address) => children(address, ts).flatMap((c) => [c.address, ...under(c.address)]);
  return all.filter((p) => tabs.has(p.tab) && p.terminal).flatMap((p) => [p.terminal, ...under(p.terminal)]);
}

// The fold control on a row with sub-agents: shown on hover, and always while folded.
function fold(v, t, key, open, shown) {
  return div()
    .id(`fold-${key}`)
    .w(17.5)
    .h(17.5)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(3.5)
    .opacity(shown ? 1 : 0)
    .cursor_pointer()
    .hover((s) => s.bg(t.selected))
    // Acts on the press and stops it: inside a clickable row, the row's own click
    // would otherwise take it.
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); toggle(v, key, cx); })
    .child(icon(open ? "sidebar-chevron-down" : "sidebar-chevron-right", 10.5, t.fade(0.4)));
}

// A row's title, the unread dot while it wants your attention unseen (see isUnread), and
// "(+N subagents)" while its sub-agents are folded away.
function title(t, text, unread, folded, count) {
  return h_flex().flex_1().min_w(0).items_center()
    .child(div().min_w(0).truncate().text_size(12.25).font_weight(600).child(text))
    // Whitby's unread dot, 5px, raised to the top of the title's capitals.
    .when(unread, (el) => el.child(div().ml(3).size(5).flex_none().rounded_full().relative().top(-4).bg(t.blue)))
    .when(folded, (el) => el.child(div().ml(4).flex_none().text_size(12.25).text_color(t.fade(0.7)).child(`(+${count} ${count === 1 ? "subagent" : "subagents"})`)));
}

// Sub-agents under a terminal, depth first, each indented one level more; a folded
// parent hides its own. Each shows in the tab's lead pane (see show); the one shown
// takes the selection. The agent icon stays in the top-level rows' column; only the
// status dot and title are indented.
function subRows(v, t, address, depth, go, showing, ts, pos) {
  return children(address, ts).flatMap((c) => {
    const key = `kids:${c.key}`;
    const kids = subCount(c.address, ts);
    const open = !v.folded.has(key);
    const on = c.address === showing;
    const k = c.terminal;
    if (on) pos.selected = pos.y;
    pos.y += ROW;
    const r = h_flex()
      .id(`sub-${c.key}`)
      .h(ROW)
      .flex_none()
      .pl(5.25 + PAD)
      .pr(10.5)
      .gap(5.25)
      .items_center()
      .cursor_pointer()
      .text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.rowHover))
      .on_hover((on, cx) => { if (on) v.hoverRow = c.key; else if (v.hoverRow === c.key) v.hoverRow = null; cx.notify(); })
      .on_click(() => go(c.address))
      .child(agentIcon(k.program?.agent || k.agent ? { program: k.program, app: k.agent } : null, on))
      .child(h_flex().ml(NEST * depth).w(14).flex_none().justify_center().items_center().child(statusMark(t, subStatus(c))))
      .child(title(t, childTitle(c), false, kids > 0 && !open, kids))
      .children(helpers(t, c.key, helperCount(c.address, ts)))
      .children(stats(t, badges(v.stats?.[c.address], SHOW.rowCpu, SHOW.rowMem), c.key, v.stats?.[c.address]))
      .when(kids > 0, (el) => el.child(fold(v, t, key, open, v.hoverRow === c.key || !open)));
    return [r, ...(kids > 0 && open ? subRows(v, t, c.address, depth + 1, go, showing, ts, pos) : [])];
  });
}

function row(v, t, space, tab, all, ts, selected, pos) {
  const p = lead(tab, all);
  const key = `kids:${p?.terminal}`;
  const kids = subCount(p?.terminal, ts);
  const open = !v.folded.has(key);
  const go = (terminal) => show(space, tab, p, terminal);
  // A sub-agent shown in this row's pane in place of its own (see show).
  const f = focused();
  const showing = selected && p && f?.pane === p.pane ? f.shown : null;
  if (selected) pos.selected = pos.y;
  pos.y += ROW;
  const r = h_flex()
    .id(`row-${tab.id}`)
    .h(ROW)
    .flex_none()
    .pl(5.25 + PAD)
    .pr(10.5)
    .gap(5.25)
    .items_center()
    .cursor_pointer()
    .text_color(selected ? t.foreground : t.muted)
    .hover((s) => s.bg(t.rowHover))
    .on_hover((on, cx) => { if (on) v.hoverRow = tab.id; else if (v.hoverRow === tab.id) v.hoverRow = null; cx.notify(); })
    .on_click(() => { if (!v.drag) go(); })
    .on_mouse_down("left", (e) => press(v, tab.id, e))
    .on_mouse_down("right", () => openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: tab.id, space: space.id } } }))
    .child(agentIcon(isAgent(tab, all) ? p : null, Boolean(p) && f?.pane === p.pane))
    .child(h_flex().w(14).flex_none().justify_center().items_center().child(statusMark(t, stateWithAsking(tab.status, p?.terminal, true, reportOf(p?.terminal, ts)))))
    // A bee while its agent has a swarm going (see kit.js SWARMING), in the row's text color.
    .when(swarmingOf(p?.terminal), (el) => el.child(icon("bee", 14)))
    .child(title(t, tabTitle(tab, all), Boolean(p?.terminal) && isUnread(tab.status, p.terminal, ts), kids > 0 && !open, kids))
    .children(helpers(t, tab.id, helperCount(p?.terminal, ts)))
    .children(stats(t, badges(v.stats?.[p?.terminal], SHOW.rowCpu, SHOW.rowMem), tab.id, v.stats?.[p?.terminal]))
    .when(kids > 0, (el) => el.child(fold(v, t, key, open, v.hoverRow === tab.id || !open)));
  return [r, ...(kids > 0 && open ? subRows(v, t, p.terminal, 1, go, showing, ts, pos) : [])];
}

function addRow(t, space, section, pos) {
  pos.y += ROW;
  return h_flex()
    .id(`add-${space.id}-${section.id}`)
    .h(ROW)
    .flex_none()
    .pl(31.5 + PAD)
    .pr(10.5)
    .gap(5.25)
    .items_center()
    .cursor_pointer()
    .text_size(10.5)
    .text_color(t.fade(0.5))
    .hover((s) => s.text_color(t.muted))
    .on_click(() => add(space, section))
    .child(h_flex().w(14).flex_none().justify_center().child(icon("sidebar-plus", 10.5)))
    .child(div().child(section.add));
}

function section(v, t, space, sec, tabs, first, all, ts, pos) {
  const key = `${space.id}:${sec.id}`;
  const open = !v.folded.has(key);
  const working = tabs.filter((tab) => tab.status === "working").length;
  const count = sec.id === "agents" ? `${working}/${tabs.length}` : String(tabs.length);
  pos.y += (first ? 0 : SECTION_GAP) + ROW;
  const header = h_flex()
    .id(`sec-${key}`)
    .h(ROW)
    .flex_none()
    .pl(10.5 + PAD).pr(10.5)
    .gap(5.25)
    .items_center()
    .when(!first, (el) => el.mt(SECTION_GAP))
    .on_hover((on, cx) => {
      if (on) v.hover = key;
      else if (v.hover === key) v.hover = null;
      cx.notify();
    })
    .child(div().id(`sec-fold-${key}`).ml(-5.25).w(21).h(21).flex_none().flex().items_center().justify_center().rounded(3.5)
      .cursor_pointer().hover((s) => s.bg(t.selected)).on_click((_e, cx) => toggle(v, key, cx))
      .child(icon(open ? "sidebar-chevron-down" : "sidebar-chevron-right", 10.5, t.fade(0.4))))
    .child(h_flex().w(14).flex_none().justify_center().child(icon(sec.icon, 10.5, t.fade(0.6))))
    .child(div().flex_none().text_size(10).font_weight(600).text_color(t.fade(0.6)).child(sec.label))
    .child(div().flex_1().min_w(0).h(1).bg(t.fade(0.15)))
    .child(div().id(`sec-add-${key}`).size(17.5).flex_none().flex().items_center().justify_center().rounded(3.5)
      .text_color(t.muted).opacity(v.hover === key ? 1 : 0).cursor_pointer().hover((s) => s.bg(t.hover))
      .tooltip(sec.add).on_click((_e, cx) => { cx.stop_propagation(); add(space, sec); })
      .child(icon("sidebar-plus", 10.5)))
    .child(div().id(`sec-count-${key}`).flex_none().text_size(10).text_color(t.fade(0.5))
      .when(sec.id === "agents", (el) => el.tooltip(`${count} ${tabs.length === 1 ? "Agent" : "Agents"} Working`))
      .child(count));
  if (!open) return [header];
  const shown = space.tabs.find((tab) => tab.active);
  // Each tab's rows (its own and its sub-agents'), where they start and how tall they are.
  const blocks = tabs.map((tab) => {
    const y = pos.y, before = pos.selected;
    const selected = space.active && tab.id === shown?.id;
    const els = row(v, t, space, tab, all, ts, selected, pos);
    v.geo.set(tab.id, { sec: key, space: space.id, y, h: pos.y - y });
    return { tab, y, h: pos.y - y, els, selected, holds: pos.selected !== before };
  });
  const rows = arrange(v, t, space, key, blocks, all, ts, pos);
  return [header, ...(rows.length ? rows : v.filter ? [] : [addRow(t, space, sec, pos)])];
}

// Dragging a tab's row reorders the tabs of its section (Herdr's tab.move). A press that
// moves a few pixels lifts the row, with its sub-agents, and it follows the pointer within
// its section; the rows it passes slide aside, and an outline holds the place it will land.
// Releasing settles it there and moves the tab; leaving the list or scrolling puts it back.
// A section of one, or the list while the filter hides rows, doesn't drag.
function press(v, id, e) {
  const g = v.geo.get(id);
  if (v.filter || v.drag || !g || !e.local_position) return;
  if ([...v.geo.values()].filter((x) => x.sec === g.sec).length < 2) return;
  // Where the list's top is in the window, to turn the pointer into a place in the list.
  v.press = { tab: id, sec: g.sec, space: g.space, startY: e.position.y, origin: e.position.y - e.local_position.y - g.y, grab: e.local_position.y };
}

function moveDrag(v, e, cx) {
  const p = v.press;
  if (!p || v.drag?.settling) return;
  if (!v.drag && Math.abs(e.position.y - p.startY) < DRAG_START) return;
  v.drag ??= { ...p };
  v.drag.y = e.position.y - p.origin;
  cx.notify();
}

function endDrag(v, cx, drop) {
  v.press = null;
  const d = v.drag;
  if (!d || d.settling) return;
  d.settling = true;
  if (!drop) d.k = d.from;
  cx.notify();
  cx.timer.after(SETTLE, (cx) => {
    if (drop && d.k !== d.from) moveTab(v, d);
    v.drag = null;
    cx.notify();
  });
}

// Moves the tab to its new place in its space: before the row it landed above, else after
// the last. The sidebar shows that order at once, until Herdr's own catches up.
function moveTab(v, d) {
  const space = spaces().find((s) => s.id === d.space);
  if (!space || !d.rest.length) return;
  const ids = ordered(v, space).map((tab) => tab.id).filter((id) => id !== d.tab);
  const anchor = ids.indexOf(d.rest[Math.min(d.k, d.rest.length - 1)]);
  if (anchor < 0) return;
  const at = d.k < d.rest.length ? anchor : anchor + 1;
  ids.splice(at, 0, d.tab);
  v.order.set(space.id, { ids, until: Date.now() + 3000 });
  run("tab.move", { id: d.tab, index: at + 1 });
}

// A space's tabs in the order a drop gave them, until Herdr reports that order (or a few
// seconds pass: then it didn't take).
function ordered(v, space) {
  const o = v.order.get(space.id);
  if (!o) return space.tabs;
  const ids = space.tabs.map((tab) => tab.id);
  if (Date.now() > o.until || ids.join() === o.ids.join()) { v.order.delete(space.id); return space.tabs; }
  const rank = (tab) => { const i = o.ids.indexOf(tab.id); return i < 0 ? o.ids.length + ids.indexOf(tab.id) : i; };
  return [...space.tabs].sort((a, b) => rank(a) - rank(b));
}

// A section's rows, each tab's in a block of its own. While one of its rows is dragged: the
// lifted block's place is an outline, the others offset to where they go, sliding there,
// and the lifted copy (see sidebar) follows the pointer.
function arrange(v, t, space, key, blocks, all, ts, pos) {
  const d = v.drag?.sec === key ? v.drag : null;
  const from = d ? blocks.findIndex((b) => b.tab.id === d.tab) : -1;
  if (from < 0) return blocks.map((b) => v_flex().id(`blk-${b.tab.id}`).flex_none().children(b.els));
  const lifted = blocks[from];
  const rest = blocks.filter((b) => b !== lifted);
  const top = blocks[0].y;
  const room = blocks.reduce((sum, b) => sum + b.h, 0);
  // Where it lands: past each row whose middle the lifted row's middle has passed, counted
  // as if the lifted row were out of the list. Settling, it's where it was dropped.
  let k = 0, slot = top;
  if (d.settling) {
    k = d.k;
    for (const b of rest.slice(0, k)) slot += b.h;
  } else {
    d.at = Math.max(top, Math.min(top + room - lifted.h, d.y - d.grab));
    const middle = d.at + lifted.h / 2;
    for (const b of rest) {
      if (slot + b.h / 2 >= middle) break;
      k++;
      slot += b.h;
    }
  }
  if (d.settling) d.at = slot;
  Object.assign(d, { k, from, rest: rest.map((b) => b.tab.id) });
  const shift = new Map([[lifted.tab.id, slot - lifted.y]]);
  let y = top;
  rest.forEach((b, j) => {
    if (j === k) y += lifted.h;
    shift.set(b.tab.id, y - b.y);
    y += b.h;
  });
  // The selection bar goes with its row; the lifted copy carries its own.
  const held = blocks.find((b) => b.holds);
  if (held === lifted) pos.selected = null;
  else if (held) pos.selected += shift.get(held.tab.id);
  const copy = { y: 0, selected: null };
  d.ghost = { els: row(v, t, space, lifted.tab, all, ts, lifted.selected, copy), bar: copy.selected };
  const slide = { duration: SLIDE, easing: "ease-out" };
  return blocks.map((b) => {
    const el = v_flex().id(`blk-${b.tab.id}`).flex_none().relative().top(shift.get(b.tab.id)).transition("top", slide);
    if (b !== lifted) return el.children(b.els);
    return el
      .child(div().absolute().top(2).bottom(2).left(PAD).right(6).rounded(3).bg(alpha(t.blue, 0.07)).border(1).border_color(alpha(t.blue, 0.5)))
      .child(v_flex().opacity(0).children(b.els));
  });
}

// Whitby's hover action on a project header (Reveal in Finder, on by default).
function reveal(v, t, space, all) {
  const folder = place(space, all);
  return div()
    .id(`proj-reveal-${space.id}`)
    .size(18)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(3.5)
    .bg(t.selected)
    .text_color(t.muted)
    .opacity(v.hoverProject === space.id ? 1 : 0)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover).text_color(t.foreground))
    .tooltip("Reveal in Finder")
    .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); exec("open", [folder]); })
    .child(icon("folder", 10.5));
}

function project(v, t, space, all, ts, pos) {
  const open = !v.folded.has(space.id);
  const matches = (tab) => !v.filter || space.name.toLowerCase().includes(v.filter) || tabTitle(tab, all).toLowerCase().includes(v.filter);
  const tabs = ordered(v, space).filter((tab) => !tab.settled && matches(tab));
  if (v.filter && !tabs.length && !space.name.toLowerCase().includes(v.filter)) return [];
  const working = space.tabs.some((tab) => tab.status === "working");
  pos.y += HEADER;
  const header = h_flex()
    .id(`proj-${space.id}`)
    .h(HEADER)
    .flex_none()
    .pl(10.5 + PAD).pr(10.5)
    .gap(5.25)
    .items_center()
    .bg(t.front)
    .border_b(1)
    .border_color(t.border)
    .when(open, (el) => el.shadow_xs())
    .cursor_pointer()
    .on_hover((on, cx) => { if (on) v.hoverProject = space.id; else if (v.hoverProject === space.id) v.hoverProject = null; cx.notify(); })
    .on_click(() => select(space, null))
    .on_mouse_down("right", () => openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: space.id } } }))
    .child(div().id(`proj-fold-${space.id}`).ml(-5.25).w(21).h(21).flex_none().flex().items_center().justify_center().rounded(3.5)
      .hover((s) => s.bg(t.selected))
      .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); toggle(v, space.id, cx); })
      .child(icon(open ? "sidebar-chevron-down" : "sidebar-chevron-right", 10.5, working ? t.running : t.fade(0.4))))
    .child(div().flex_1().min_w(0).truncate().text_size(12.25).font_weight(700).text_color(t.foreground).child(space.name))
    .children(stats(t, badges(spaceTerminals(space, all, ts).reduce((sum, a) => {
      const s = v.stats?.[a];
      return s ? { cpu: sum.cpu + s.cpu, mem: sum.mem + s.mem } : sum;
    }, { cpu: 0, mem: 0 }), SHOW.projectCpu, SHOW.projectMem)))
    .when(!space.machine, (el) => el.child(reveal(v, t, space, all)));
  if (!open) return [header];
  const agents = tabs.filter((tab) => isAgent(tab, all));
  const shells = tabs.filter((tab) => !isAgent(tab, all));
  pos.y += BODY_PAD;
  const rows = [
    ...section(v, t, space, SECTIONS[0], agents, true, all, ts, pos),
    ...section(v, t, space, SECTIONS[1], shells, false, all, ts, pos),
  ];
  pos.y += BODY_PAD + 1;
  const body = v_flex()
    .id(`proj-body-${space.id}`)
    .flex_none()
    .py(BODY_PAD)
    .bg(t.body)
    .border_b(1)
    .border_color(t.border)
    .children(rows);
  return [header, body];
}

// The filter's field: in dark, edged in the border, as Zed One Dark's search field.
const filterField = (t, input) => (t.dark ? input.border(1).border_color(t.border).rounded(4) : input);

export function sidebar(v) {
  const t = palette();
  const all = panes();
  const ts = terminals();
  const active = window()?.active !== false;
  const pos = { y: 0, selected: null };
  showHome(v, spaces().length === 0);
  showChat(v);
  markRead(ts);
  v.geo = new Map();
  if (v.drag) v.drag.ghost = null;
  const projects = spaces().flatMap((space) => project(v, t, space, all, ts, pos));
  // A dragged row whose tab has gone, or whose section isn't showing, is let go.
  const d = v.drag?.ghost ? v.drag : (v.drag = null);
  // Whitby's selection: one blue bar, 85% of the row tall, sliding between rows in 200ms
  // (with the rows, as a dragged row passes it).
  const selectionBar = (id, top) => div().id(id).absolute().left(-0.25).top(top + ROW * 0.075).w(3.5).h(ROW * 0.85).rounded_r(3.5).bg(t.blue);
  const bar = pos.selected === null ? [] : [selectionBar("whitby-selection", pos.selected).opacity(active ? 1 : 0.4)
    .transition("top", d ? { duration: SLIDE, easing: "ease-out" } : { duration: 200, easing: "ease-in-out" })];
  // The dragged row, lifted over the list. Its cover takes the pointer (a grabbing hand),
  // so the copy's own row doesn't.
  const ghost = !d ? [] : [v_flex().id("whitby-drag").absolute().left(0).right(0).top(d.at).bg(t.front).rounded(3).shadow_md()
    .when(Boolean(d.settling), (el) => el.transition("top", { duration: SETTLE, easing: "ease-out" }))
    .children(d.ghost.els)
    .when(d.ghost.bar !== null, (el) => el.child(selectionBar("whitby-drag-selection", d.ghost.bar)))
    .child(div().id("whitby-drag-cover").absolute().top(0).bottom(0).left(0).right(0).cursor_grabbing())];
  return v_flex()
    .id("whitby-sidebar")
    .size_full()
    .min_h(0)
    .bg(t.chrome)
    .child(h_flex().id("filter").h(35).flex_none().pl(8 + PAD).pr(8).gap(4).items_center().border_b(1).border_color(t.border).bg(t.bar)
      .child(icon("search", 14, t.muted))
      .child(filterField(t, Input.new(v.input).flex_1().min_w(0).py(4).px(4).bg(t.field).text_size(13).text_color(t.foreground))))
    .child(v_flex().id("projects").relative().flex_1().min_h(0).overflow_y_scrollbar()
      .on_mouse_move((e, cx) => moveDrag(v, e, cx))
      .on_mouse_up("left", (_e, cx) => endDrag(v, cx, true))
      .on_hover((on, cx) => { if (!on) endDrag(v, cx, false); })
      .on_scroll_wheel((_e, cx) => endDrag(v, cx, false))
      .children([...projects, ...bar, ...ghost]));
}
