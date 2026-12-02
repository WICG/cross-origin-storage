// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

// Static image of the overlap page's Venn diagram (`index.html`), for places
// that cannot run the page, such as Markdown on GitHub. `writeOverlap()`
// renders it from the same summary it writes to `overlap.json`, and the
// layout comes from `venn-layout.js`, which the page uses too, so the image
// shows what the page shows with every source selected. It adds a legend,
// since most circles are too small for their label at this size.
//
// Run it on its own to redraw the image from the committed `overlap.json`.

import fs from 'fs';
import { fileURLToPath } from 'url';
// The browser build of venn.js the page loads, vendored so both run the same
// code. It is a UMD bundle, which sets `globalThis.venn` when imported as a
// module.
import './vendor/venn.js/venn.min.js';
import {
  WIDTH,
  HEIGHT,
  sourceHue,
  projectRegions,
  computeLayout,
} from './venn-layout.js';

export const OUTPUT_SVG = 'overlap.svg';

const { venn } = globalThis;

// A circle smaller than this, in layout units, gets no label in the diagram,
// only its row in the legend.
const MIN_LABEL_RADIUS = 40;
const HEADER = 64;
const LEGEND = 380;
const ROW = 30;
const PAD = 24;

const fmt = new Intl.NumberFormat('en-US');

function escape(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// venn.js starts its fit from random positions, so the same data could yield
// a different image on every run. A fixed seed keeps the image stable until
// the data changes.
function seeded(fn) {
  const random = Math.random;
  let state = 0x2545f491;
  Math.random = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
  try {
    return fn();
  } finally {
    Math.random = random;
  }
}

export function renderOverlapSvg(data) {
  const count = data.sources.length;
  const selected = new Set(data.sources.map((_, i) => i));
  const regions = projectRegions(data, selected);
  const layout = seeded(() => computeLayout(venn, data, selected, regions));
  const color = (i) =>
    `--color: oklch(var(--shade-${i % 2}) 0.15 ${sourceHue(i, count).toFixed(1)})`;

  // Large circles first, so a small one is never hidden under a larger one's
  // fill. The legend lists sources in the same order.
  const order = [...selected].sort(
    (a, b) => data.sources[b].size - data.sources[a].size,
  );

  const width = WIDTH + LEGEND;
  const height = Math.max(HEIGHT, PAD + order.length * ROW) + HEADER;
  const date = data.generated.slice(0, 10);

  const circles = [];
  const labels = [];
  for (const i of order) {
    const { x, y, radius, text } = layout[String(i)];
    const source = data.sources[i];
    circles.push(
      `<circle cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="${radius.toFixed(2)}" style="${color(i)}"/>`,
    );
    if (radius < MIN_LABEL_RADIUS) continue;
    const at = text ?? { x, y };
    labels.push(
      `<text x="${at.x.toFixed(2)}" y="${(at.y - 8).toFixed(2)}">` +
        `<tspan x="${at.x.toFixed(2)}">${escape(source.label)}</tspan>` +
        `<tspan x="${at.x.toFixed(2)}" dy="1.2em" class="count">${fmt.format(source.size)}</tspan>` +
        `</text>`,
    );
  }

  const legend = order.map((i, row) => {
    const y = PAD + row * ROW;
    const source = data.sources[i];
    return (
      `<g transform="translate(${WIDTH} ${y})">` +
      `<circle cx="8" cy="0" r="7" class="swatch" style="${color(i)}"/>` +
      `<text x="26" y="5">${escape(source.label)}</text>` +
      `<text x="${LEGEND - PAD}" y="5" class="count" text-anchor="end">${fmt.format(source.size)}</text>` +
      `</g>`
    );
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title">
<title id="title">How the ${count} sources of the Public Hash List overlap: ${fmt.format(data.total)} distinct hashes as of ${date}</title>
<style>
  svg {
    --surface: #fcfcfb;
    --border: #dedcd6;
    --text-primary: #0b0b0b;
    --text-secondary: #52514e;
    --shade-0: 0.58;
    --shade-1: 0.74;
    font-family: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    svg {
      --surface: #1a1a19;
      --border: #34332f;
      --text-primary: #f0efec;
      --text-secondary: #c3c2b7;
      --shade-0: 0.66;
      --shade-1: 0.8;
    }
  }
  .background { fill: var(--surface); stroke: var(--border); }
  circle { fill: var(--color); fill-opacity: 0.2; stroke: var(--color); stroke-width: 1.5; }
  circle.swatch { fill-opacity: 0.35; }
  text { fill: var(--text-primary); font-size: 15px; }
  .count { fill: var(--text-secondary); font-size: 14px; font-variant-numeric: tabular-nums; }
  .diagram text { text-anchor: middle; paint-order: stroke; stroke: var(--surface); stroke-width: 3px; stroke-linejoin: round; }
  .heading { font-size: 22px; font-weight: 600; }
</style>
<rect class="background" x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="8"/>
<text class="heading" x="${PAD}" y="38">Public Hash List sources</text>
<text class="count" x="${width - PAD}" y="38" text-anchor="end">${fmt.format(data.total)} distinct hashes · ${date}</text>
<g transform="translate(0 ${HEADER})">
<g class="diagram">
${circles.join('\n')}
${labels.join('\n')}
</g>
${legend.join('\n')}
</g>
</svg>
`;
}

export function writeOverlapSvg(data) {
  fs.writeFileSync(OUTPUT_SVG, renderOverlapSvg(data), 'utf8');
  console.log(`Overlap diagram written to '${OUTPUT_SVG}'.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeOverlapSvg(JSON.parse(fs.readFileSync('overlap.json', 'utf8')));
}
