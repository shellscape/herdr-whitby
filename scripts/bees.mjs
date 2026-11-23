// Draws Whitby's swarm bees (mods/whitby/bees): pixel bees from a few round shapes, in
// each colour a swarm member can be (Antigravity's twelve hues and the coordinator's
// gold), awake and asleep, with their wings up and down and the coordinator's crown as
// layers of their own. Also the comb's hexagon cells. Run: node scripts/bees.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "../mods/whitby/bees");
const W = 20, H = 16;
const HUES = [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60, 46];

function hex(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return "#" + [f(0), f(8), f(4)].map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
}
const inside = (x, y, cx, cy, rx, ry) => ((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2 <= 1;
const blank = () => Array.from({ length: H }, () => Array(W).fill("."));
// Rings every filled pixel with an outline pixel where it meets empty space.
function outline(g, mark = "o") {
  const out = g.map((r) => [...r]);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (g[y][x] !== ".") continue;
    if ([[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => g[y + dy]?.[x + dx] && g[y + dy][x + dx] !== ".")) out[y][x] = mark;
  }
  return out;
}

function body(asleep) {
  let g = blank();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    // The abdomen an egg, narrower at the sting; the head a ball, a line between them.
    const ry = 3.4 * (0.78 + 0.22 * Math.min(1, Math.max(0, (x - 1) / 10)));
    if (inside(x, y, 7.2, 10.4, 6.0, ry)) g[y][x] = x === 5 || x === 6 || x === 9 || x === 10 ? "d" : "b";
    if (inside(x, y, 15.0, 9.6, 2.7, 2.7)) g[y][x] = "D";
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if ("bdh".includes(g[y][x]) && (g[y][x + 1] === "D" || g[y - 1]?.[x + 1] === "D")) g[y][x] = "o";
  for (const [x, y] of [[3, 8], [4, 8], [2, 9]]) if (g[y][x] === "b") g[y][x] = "h";
  g[10][0] = "D";
  g = outline(g);
  if (asleep) { g[9][15] = "c"; g[9][16] = "c"; }
  else { g[8][15] = "e"; g[8][16] = "e"; g[9][15] = "e"; g[9][16] = "p"; }
  for (const [x, y] of [[14, 6], [13, 5], [13, 4], [16, 6], [17, 5], [18, 4]]) g[y][x] = "o";
  return g;
}
function wings(up) {
  let g = blank();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (up ? inside(x, y, 5.6, 4.6, 2.1, 3.6) || inside(x, y, 9.9, 5.4, 1.9, 2.9) : inside(x, y, 3.8, 7.6, 3.0, 1.6) || inside(x, y, 8.6, 6.8, 2.6, 1.6)) g[y][x] = "w";
  }
  return outline(g, "W");
}
function crown() {
  const g = blank();
  for (const [x, y] of [[13, 2], [15, 2], [17, 2], [13, 3], [14, 3], [15, 3], [16, 3], [17, 3], [13, 4], [15, 4], [17, 4]]) g[y][x] = "k";
  g[4][14] = "K"; g[4][16] = "K";
  return g;
}
function svg(g, colors) {
  let out = "";
  g.forEach((row, y) => {
    for (let x = 0; x < W;) {
      const c = row[x];
      if (c === ".") { x++; continue; }
      let w = 1;
      while (x + w < W && row[x + w] === c) w++;
      const [fill, op] = [].concat(colors[c]);
      out += `<rect x="${x}" y="${y}" width="${w}" height="1" fill="${fill}"${op ? ` fill-opacity="${op}"` : ""}/>`;
      x += w;
    }
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W * 2}" height="${H * 2}" viewBox="0 0 ${W} ${H}" shape-rendering="crispEdges">${out}</svg>\n`;
}

mkdirSync(OUT, { recursive: true });
for (const h of HUES) {
  const c = { b: hex(h, 78, 60), h: hex(h, 92, 82), d: hex(h, 48, 27), D: hex(h, 30, 17), o: hex(h, 40, 11), e: "#ffffff", p: hex(h, 40, 11), c: hex(h, 25, 55) };
  writeFileSync(join(OUT, `bee-${h}.svg`), svg(body(false), c));
  writeFileSync(join(OUT, `bee-${h}-asleep.svg`), svg(body(true), c));
}
const wing = { w: ["#ffffff", 0.88], W: "#93a7bd" };
writeFileSync(join(OUT, "wings-up.svg"), svg(wings(true), wing));
writeFileSync(join(OUT, "wings-down.svg"), svg(wings(false), wing));
writeFileSync(join(OUT, "crown.svg"), svg(crown(), { k: "#ffd23f", K: "#e5484d" }));
// The comb's cells: flat-topped hexagons, tinted where they're drawn (svg's text color).
const pts = (r) => [0, 60, 120, 180, 240, 300].map((a) => `${(52 + r * Math.cos((a * Math.PI) / 180)).toFixed(2)},${(45 + r * Math.sin((a * Math.PI) / 180)).toFixed(2)}`).join(" ");
const cell = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="104" height="90" viewBox="0 0 104 90">${body}</svg>\n`;
writeFileSync(join(OUT, "cell.svg"), cell(`<polygon points="${pts(51)}" fill="currentColor"/>`));
writeFileSync(join(OUT, "cell-edge.svg"), cell(`<polygon points="${pts(50)}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>`));
writeFileSync(join(OUT, "cell-glow.svg"), cell(`<polygon points="${pts(47.5)}" fill="none" stroke="currentColor" stroke-width="7" stroke-linejoin="round"/>`));
writeFileSync(join(OUT, "cell-cap.svg"), cell(`<polygon points="${pts(38)}" fill="currentColor"/>`));
console.log("bees drawn");
