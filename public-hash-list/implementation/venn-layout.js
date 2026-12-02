// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

// Venn layout shared by the overlap page (`index.html`) and the static image
// that `overlap-svg.js` renders from `overlap.json`, so both draw the same
// circles. Every function is pure: the caller passes in `venn.js`, the summary
// from `overlap.json`, and the set of selected source indices.

// The layout runs in a fixed coordinate space; each view maps it onto its
// element, whatever its size.
export const WIDTH = 1000;
export const HEIGHT = 700;

// The hue of each source's color. Hues are spread evenly around the OKLCH
// wheel and follow the source's position in `overlap.json`, so a source keeps
// its color when others are deselected. Every other source takes the lighter
// shade, so sources with neighboring hues still differ in lightness.
export function sourceHue(index, count) {
  return 25 + (index * 360) / count;
}

// Project the stored regions onto the selected sources: a digest that only
// unselected sources vouch for drops out, and the rest merge by the selected
// part of their source set.
export function projectRegions(data, selected) {
  const merged = new Map();
  for (const { sets, size, example } of data.regions) {
    const projected = sets.filter((i) => selected.has(i));
    if (!projected.length) continue;
    const id = projected.join(',');
    const region = merged.get(id);
    if (!region) merged.set(id, { sets: projected, size, example });
    else {
      region.size += size;
      if (example.length < region.example.length) {
        region.example = example;
      }
    }
  }
  return [...merged.values()].sort((a, b) => b.size - a.size);
}

// The number of digests that all of `sets` vouch for, other sources
// notwithstanding.
export function intersectionSize(regions, sets) {
  let size = 0;
  for (const region of regions) {
    if (sets.every((i) => region.sets.includes(i))) size += region.size;
  }
  return size;
}

function subsets(sets, maxSize) {
  const out = [];
  const walk = (start, current) => {
    if (current.length) out.push(current);
    if (current.length === maxSize) return;
    for (let i = start; i < sets.length; i++) {
      walk(i + 1, [...current, sets[i]]);
    }
  };
  walk(0, []);
  return out;
}

// Circle positions and radii, keyed by source index, in the `WIDTH` ×
// `HEIGHT` space, each with the centre of its label as `text`.
export function computeLayout(venn, data, selected, regions) {
  // venn.js fits circles to the pairwise overlaps and scores the fit on every
  // area it is given, so triples help; higher orders add little and grow
  // combinatorially.
  const areas = new Map();
  for (const i of selected) {
    areas.set(String(i), { sets: [String(i)], size: data.sources[i].size });
  }
  for (const region of regions) {
    for (const sets of subsets(region.sets, 3)) {
      if (sets.length < 2) continue;
      const id = sets.join(',');
      if (!areas.has(id)) {
        areas.set(id, {
          sets: sets.map(String),
          size: intersectionSize(regions, sets),
        });
      }
    }
  }
  const list = [...areas.values()];
  if (list.length === 1) {
    const [only] = list;
    return {
      [only.sets[0]]: {
        x: WIDTH / 2,
        y: HEIGHT / 2,
        radius: HEIGHT / 2 - 20,
      },
    };
  }
  let solution = venn.venn(list);
  solution = venn.normalizeSolution(solution, Math.PI / 2);
  const scaled = venn.scaleSolution(solution, WIDTH, HEIGHT, 20);
  const centres = venn.computeTextCentres(
    scaled,
    list.filter((a) => a.sets.length === 1),
  );
  for (const [key, circle] of Object.entries(scaled)) {
    circle.text = centres[key];
  }
  return scaled;
}
