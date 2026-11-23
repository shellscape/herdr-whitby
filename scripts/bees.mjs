// Draws Whitby's swarm bees (mods/whitby/bees): a round bee in each colour a swarm member
// can be (Antigravity's twelve hues and the coordinator's gold), awake and asleep, with its
// wings up and down and the coordinator's crown as layers of their own; and the comb's
// hexagon cells. Each bee is 40 by 32. Run: node scripts/bees.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "../mods/whitby/bees");
const HUES = [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60, 46];

function hex(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return "#" + [f(0), f(8), f(4)].map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
}
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="32" viewBox="0 0 40 32">${body}</svg>\n`;

// The body: a plump striped abdomen with a sting, a round head with an eye, two antennae.
function bee(h, asleep, crowned) {
  const c = {
    body: hex(h, 82, 62), light: hex(h, 95, 82), shade: hex(h, 70, 46),
    band: hex(h, 45, 22), line: hex(h, 45, 16), head: hex(h, 30, 20),
  };
  const eye = asleep
    ? `<path d="M30.6 18.6q1.7 1.5 3.4 0" fill="none" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round"/>`
    : `<circle cx="32.3" cy="17.9" r="2.3" fill="#ffffff"/><circle cx="32.9" cy="18.2" r="1.3" fill="${c.line}"/><circle cx="33.3" cy="17.6" r="0.5" fill="#ffffff"/>`;
  return svg(`
<defs><clipPath id="b"><ellipse cx="17" cy="20.5" rx="11.5" ry="8.5"/></clipPath></defs>
${crowned ? "" : `<path d="M27.6 14.2C28.4 10.6 29.6 8 31.4 6.6" fill="none" stroke="${c.line}" stroke-width="1.3" stroke-linecap="round"/>
<path d="M30.6 14.6C32.4 11.6 34.6 9.8 37 9.2" fill="none" stroke="${c.line}" stroke-width="1.3" stroke-linecap="round"/>
<circle cx="31.6" cy="6.4" r="1.3" fill="${c.line}"/><circle cx="37.2" cy="9.1" r="1.3" fill="${c.line}"/>`}
<path d="M6.2 19.4L2 21.2L6.4 22.8Z" fill="${c.line}" stroke="${c.line}" stroke-width="1" stroke-linejoin="round"/>
<g clip-path="url(#b)">
  <rect x="4" y="11" width="26" height="20" fill="${c.body}"/>
  <ellipse cx="17" cy="27.5" rx="13" ry="5" fill="${c.shade}"/>
  <path d="M11.2 11v20h3.6V11zM18.6 11v20h3.6V11z" fill="${c.band}"/>
  <ellipse cx="12.5" cy="15.6" rx="4.2" ry="2" fill="${c.light}" opacity="0.85"/>
</g>
<ellipse cx="17" cy="20.5" rx="11.5" ry="8.5" fill="none" stroke="${c.line}" stroke-width="1.4"/>
<circle cx="30.8" cy="19.2" r="6" fill="${c.head}" stroke="${c.line}" stroke-width="1.4"/>
${eye}`);
}
// The wings, behind the body: raised, or lowered along its back.
const wing = (d) => `<path d="${d}" fill="#d9e8f7" fill-opacity="0.85" stroke="#8ea6bf" stroke-width="1.2" stroke-linejoin="round"/>`;
const wingsUp = svg(
  wing("M18.6 13.6C13.4 13 10.2 9.4 10.6 5.6C11 2.4 14.6 1.4 17.2 3.4C19.8 5.4 20.4 10 18.6 13.6Z") +
  wing("M20.4 13.8C20 9.6 22.2 5.4 25.6 4.8C28.4 4.4 29.6 7.2 28.2 9.8C26.8 12.4 23.6 13.8 20.4 13.8Z") +
  `<path d="M13.4 5.2C14.6 6.6 15.6 8.6 16 10.4" fill="none" stroke="#ffffff" stroke-width="1" stroke-linecap="round" opacity="0.9"/>`);
const wingsDown = svg(
  wing("M19 13.2C14.6 14.6 9.2 14 6.2 11.6C3.8 9.6 5 6.8 8 6.8C11.6 6.8 16.6 9.6 19 13.2Z") +
  wing("M20.8 13.2C19 10.2 19.8 7 22.6 6.2C25 5.6 26.4 7.6 25.6 9.8C24.8 11.8 23 13 20.8 13.2Z"));
const crown = svg(`<path d="M26 14.4L25.2 8.2L28.2 10.8L30.8 6.8L33.4 10.8L36.4 8.2L35.6 14.4Z" fill="#ffcf33" stroke="#b7860b" stroke-width="1" stroke-linejoin="round"/>
<circle cx="30.8" cy="11.9" r="1.1" fill="#e5484d"/>`);

mkdirSync(OUT, { recursive: true });
for (const h of HUES) {
  writeFileSync(join(OUT, `body-${h}.svg`), bee(h, false, h === 46));
  writeFileSync(join(OUT, `body-${h}-asleep.svg`), bee(h, true, h === 46));
}
writeFileSync(join(OUT, "wings-raised.svg"), wingsUp);
writeFileSync(join(OUT, "wings-lowered.svg"), wingsDown);
writeFileSync(join(OUT, "crown-gold.svg"), crown);
// The comb's cells: flat-topped hexagons, tinted where they're drawn (svg's text color).
const pts = (r) => [0, 60, 120, 180, 240, 300].map((a) => `${(52 + r * Math.cos((a * Math.PI) / 180)).toFixed(2)},${(45 + r * Math.sin((a * Math.PI) / 180)).toFixed(2)}`).join(" ");
const cell = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="104" height="90" viewBox="0 0 104 90">${body}</svg>\n`;
writeFileSync(join(OUT, "cell.svg"), cell(`<polygon points="${pts(51)}" fill="currentColor"/>`));
writeFileSync(join(OUT, "cell-edge.svg"), cell(`<polygon points="${pts(50)}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>`));
writeFileSync(join(OUT, "cell-glow.svg"), cell(`<polygon points="${pts(47.5)}" fill="none" stroke="currentColor" stroke-width="7" stroke-linejoin="round"/>`));
writeFileSync(join(OUT, "cell-cap.svg"), cell(`<polygon points="${pts(38)}" fill="currentColor"/>`));
console.log("bees drawn");
