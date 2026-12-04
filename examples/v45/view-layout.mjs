import { readFileSync } from 'node:fs';

const { graphDigest, layout } = JSON.parse(readFileSync(new URL('./layout.json', import.meta.url), 'utf8'));

export function v45ViewLayout(graph) {
  if (graph.graphDigest !== graphDigest) throw new TypeError('V4.5 view layout requires the exact example graph digest');
  return layout;
}
