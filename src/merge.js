import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Collapse a static group's thousands of little meshes into a few big ones (per material look
// and per 200 m tile), so a whole city costs a few dozen draw calls instead of over a thousand.

// colours a few shades apart look the same; bucketing them together saves a lot of draw calls
const q = (v) => Math.round(v * 40);
const hexOf = (c) => (c ? `${q(c.r)},${q(c.g)},${q(c.b)}` : '-');
function matKey(m) {
  return [m.type, hexOf(m.color), m.map?.source?.uuid ?? '-', m.map ? `${m.map.repeat.x},${m.map.repeat.y}` : '',
    hexOf(m.emissive), m.emissiveIntensity, m.emissiveMap?.source?.uuid ?? '-', Math.round(m.roughness * 10), Math.round(m.metalness * 10),
    m.transparent, m.opacity, m.flatShading, m.side].join('|');
}

// A surface with no glow of its own can carry its colour on its corners instead of in its material. Then every
// such surface in a tile, whatever its paint, is one mesh: a street of forty colours is one draw call, not forty.
const black = (c) => !c || (c.r === 0 && c.g === 0 && c.b === 0);
const bakes = (m) => black(m.emissive) && !m.emissiveMap && !m.vertexColors && !m.userData.keepColor;
function bakeKey(m) {
  return ['VC', m.type, m.map?.source?.uuid ?? '-', m.map ? `${m.map.repeat.x},${m.map.repeat.y}` : '', m.normalMap?.source?.uuid ?? '-', m.roughnessMap?.source?.uuid ?? '-',
    Math.round(m.roughness * 5), Math.round(m.metalness * 4), m.flatShading, m.side, m.alphaTest].join('|');
}

// every merged chunk, so the game can skip the ones lost in the haze
export const MERGED = [];

export function mergeStatic(group, tile = 200) {
  group.updateMatrixWorld(true);
  const buckets = new Map();
  const victims = [];
  group.traverse((o) => {
    if (!o.isMesh || o.userData.noMerge) return;
    for (let p = o; p && p !== group; p = p.parent) if (p.userData.lights || p.userData.noMerge) return;
    const mats = Array.isArray(o.material) ? o.material : [o.material];
    if (mats.some((m) => !m.isMeshStandardMaterial || m.transparent)) return;
    let g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    for (const name of Object.keys(g.attributes)) if (!['position', 'normal', 'uv'].includes(name)) g.deleteAttribute(name);
    if (!g.attributes.uv || !g.attributes.normal) return;
    g.applyMatrix4(o.matrixWorld);
    const wp = new THREE.Vector3().setFromMatrixPosition(o.matrixWorld);
    const cell = `${Math.floor(wp.x / tile)},${Math.floor(wp.z / tile)}`;
    const parts = Array.isArray(o.material) && g.groups.length
      ? g.groups.map((gr) => ({ mat: mats[gr.materialIndex], start: gr.start, count: gr.count }))
      : [{ mat: mats[0], start: 0, count: g.attributes.position.count }];
    for (const part of parts) {
      let sub = g;
      if (parts.length > 1 || part.count !== g.attributes.position.count) {
        sub = new THREE.BufferGeometry();
        for (const name of ['position', 'normal', 'uv']) {
          const a = g.attributes[name];
          sub.setAttribute(name, new THREE.BufferAttribute(a.array.slice(part.start * a.itemSize, (part.start + part.count) * a.itemSize), a.itemSize));
        }
      } else sub.clearGroups();
      const bake = bakes(part.mat);
      if (bake) { // paint the corners
        const n = sub.attributes.position.count, c = part.mat.color, col = new Uint16Array(n * 3), r = Math.round(c.r * 65535), gg = Math.round(c.g * 65535), b = Math.round(c.b * 65535);
        for (let i = 0; i < n; i++) { col[i * 3] = r; col[i * 3 + 1] = gg; col[i * 3 + 2] = b; }
        sub.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
      }
      const key = `${bake ? bakeKey(part.mat) : matKey(part.mat)}#${o.castShadow ? 1 : 0}#${cell}`;
      if (!buckets.has(key)) buckets.set(key, { mat: part.mat, cast: o.castShadow, geos: [], bake });
      buckets.get(key).geos.push(sub);
    }
    victims.push(o);
  });
  for (const o of victims) o.removeFromParent();
  // drop empty groups left behind
  const empties = [];
  group.traverse((o) => { if (o !== group && o.isGroup && o.children.length === 0) empties.push(o); });
  for (const e of empties) e.removeFromParent();
  for (const { mat: mat0, cast, geos, bake } of buckets.values()) {
    const merged = mergeGeometries(geos, false);
    if (!merged) continue;
    let mat = mat0;
    if (bake) { mat = mat0.clone(); mat.color.set(0xffffff); mat.vertexColors = true; mat.roughness = Math.round(mat0.roughness * 5) / 5; mat.metalness = Math.round(mat0.metalness * 4) / 4; }
    const m = new THREE.Mesh(merged, mat);
    m.castShadow = cast;
    m.receiveShadow = true;
    m.matrixAutoUpdate = false;
    m.matrix.copy(group.matrixWorld).invert(); // (the geometry is already in world space: undo the group's own move)
    group.add(m);
    merged.computeBoundingSphere();
    if (tile < 1e5) MERGED.push(m);
  }
  return buckets.size;
}
