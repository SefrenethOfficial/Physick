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
// Faceted and smooth, and near-enough finishes, all go in together as well: facets are given real normals.
// (One-sided and two-sided stay apart. Some flat markings face the wrong way and so have never shown; drawing
// everything two-sided brought them out, which is a change to how the place looks, not a saving.)
const black = (c) => !c || (c.r === 0 && c.g === 0 && c.b === 0);
const bakes = (m) => black(m.emissive) && !m.emissiveMap && !m.vertexColors && !m.userData.keepColor && m.visible !== false && m.opacity === 1;
const rough2 = (m) => (m.roughness < 0.55 ? 0.4 : 0.85), metal2 = (m) => (m.metalness < 0.5 ? 0 : 0.8);
function bakeKey(m) {
  return ['VC', m.type, m.map?.source?.uuid ?? '-', m.map ? `${m.map.repeat.x},${m.map.repeat.y}` : '', m.normalMap?.source?.uuid ?? '-', m.roughnessMap?.source?.uuid ?? '-',
    rough2(m), metal2(m), m.alphaTest, m.side, m.depthWrite, m.depthTest, m.colorWrite, m.polygonOffset, m.polygonOffsetFactor, m.polygonOffsetUnits, m.fog, m.wireframe, m.toneMapped].join('|'); // (anything else that changes how, or whether, it is drawn)
}

// the average colour of a texture, for the far-off version of a tile, which has no textures at all
const AVG = new Map();
let pix = null;
function avgOf(map) {
  if (!map) return null;
  const id = map.source.uuid;
  if (AVG.has(id)) return AVG.get(id);
  let c = null;
  try {
    const img = map.image;
    if (img && (img.width || img.videoWidth)) {
      pix ??= Object.assign(document.createElement('canvas'), { width: 4, height: 4 }).getContext('2d', { willReadFrequently: true });
      pix.clearRect(0, 0, 4, 4); pix.drawImage(img, 0, 0, 4, 4);
      const d = pix.getImageData(0, 0, 4, 4).data; let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 8) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
      if (n) c = new THREE.Color().setRGB(r / n / 255, g / n / 255, b / n / 255, THREE.SRGBColorSpace);
    }
  } catch { /* (a picture from elsewhere that can't be read: fall through to grey) */ }
  c ??= new THREE.Color(0.35, 0.35, 0.35);
  AVG.set(id, c);
  return c;
}

// Facades each have a little picture of their own, and a mesh can only use one picture, so a street of thirty
// buildings was thirty draw calls however it was merged. The pictures are stacked into one texture of many
// layers, each corner says which layer it wants, and the street is one mesh again.
const ARR = {}; // size class -> { ids: Map(source uuid -> layer), maps: [texture], uniform }
function arrClass(m) {
  const t = m.map, img = t?.image;
  if (!img || !(img.width > 0) || m.normalMap || m.roughnessMap || m.metalnessMap || m.aoMap || m.alphaMap || m.bumpMap || m.alphaTest > 0) return 0;
  if (t.wrapS !== THREE.RepeatWrapping || t.wrapT !== THREE.RepeatWrapping || t.rotation !== 0 || t.userData.live) return 0;
  const s = Math.max(img.width, img.height);
  return s <= 128 ? 128 : s <= 256 ? 256 : 0; // (big ones, shop names mostly, stay as they are: squeezed to fit they would blur)
}
function arrLayer(cls, map) {
  const A = ARR[cls] ??= { ids: new Map(), maps: [], uniform: { value: blankArr() } };
  const id = map.source.uuid;
  if (!A.ids.has(id)) { A.ids.set(id, A.maps.length); A.maps.push(map); }
  return A.ids.get(id);
}
function blankArr() { const t = new THREE.DataArrayTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, 1); t.needsUpdate = true; return t; }
function arrMaterial(mat0, cls) {
  const mat = mat0.clone(); mat.map = null; mat.color.set(0xffffff); mat.vertexColors = true; mat.flatShading = false; mat.roughness = rough2(mat0); mat.metalness = metal2(mat0);
  const u = ARR[cls].uniform;
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.mapArr = u;
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nattribute float layer;\nvarying vec3 vArrUv;').replace('#include <uv_vertex>', '#include <uv_vertex>\nvArrUv = vec3( uv, layer );');
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nuniform mediump sampler2DArray mapArr;\nvarying vec3 vArrUv;').replace('#include <map_fragment>', 'diffuseColor *= texture( mapArr, vArrUv );');
  };
  mat.customProgramCacheKey = () => 'layers';
  return mat;
}
// once everything has been merged: build the stacks
export function finishLayers() {
  for (const [cls, A] of Object.entries(ARR)) {
    const S = +cls, n = A.maps.length, data = new Uint8Array(S * S * 4 * n);
    const cv = Object.assign(document.createElement('canvas'), { width: S, height: S }), cx = cv.getContext('2d', { willReadFrequently: true });
    A.maps.forEach((map, k) => {
      cx.clearRect(0, 0, S, S);
      try { cx.drawImage(map.image, 0, 0, S, S); } catch { cx.fillStyle = '#888'; cx.fillRect(0, 0, S, S); }
      const px = cx.getImageData(0, 0, S, S).data, base = k * S * S * 4;
      if (map.flipY) for (let y = 0; y < S; y++) data.set(px.subarray((S - 1 - y) * S * 4, (S - y) * S * 4), base + y * S * 4); // (a picture's first row is its top; a texture's is its bottom)
      else data.set(px, base);
    });
    const t = new THREE.DataArrayTexture(data, S, S, n), m0 = A.maps[0];
    t.format = THREE.RGBAFormat; t.type = THREE.UnsignedByteType; t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping; t.magFilter = m0.magFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true; t.anisotropy = m0.anisotropy || 1;
    t.needsUpdate = true;
    A.uniform.value.dispose(); A.uniform.value = t;
  }
}

function areaOf(geo) {
  const p = geo.attributes.position.array; let a = 0;
  for (let i = 0; i < p.length; i += 9) {
    const ux = p[i + 3] - p[i], uy = p[i + 4] - p[i + 1], uz = p[i + 5] - p[i + 2], vx = p[i + 6] - p[i], vy = p[i + 7] - p[i + 1], vz = p[i + 8] - p[i + 2];
    a += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  return a / 2;
}

// every merged chunk, so the game can skip the ones lost in the haze
export const MERGED = [];
// and every tile: its pieces for close up, and the one plain mesh that stands in for all of them from far off
export const TILES = [];
const farMat = new THREE.MeshLambertMaterial({ vertexColors: true });
farMat.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <color_fragment>', 'diffuseColor.rgb *= vColor.rgb * vColor.rgb;'); };

export function mergeStatic(group, tile = 200) {
  group.updateMatrixWorld(true);
  const buckets = new Map();
  const victims = [];
  const far = new Map(); // cell -> the geometry for its far-off mesh
  const sph = new THREE.Sphere();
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
      const bake = bakes(part.mat), m = part.mat;
      if (bake) { // paint the corners
        if (m.flatShading) sub.computeVertexNormals(); // (no corners are shared, so these are the faces' own)
        const n = sub.attributes.position.count, c = m.color, col = new Uint16Array(n * 3), r = Math.round(c.r * 65535), gg = Math.round(c.g * 65535), b = Math.round(c.b * 65535);
        for (let i = 0; i < n; i++) { col[i * 3] = r; col[i * 3 + 1] = gg; col[i * 3 + 2] = b; }
        sub.setAttribute('color', new THREE.BufferAttribute(col, 3, true));
        // and its share of the far-off mesh: anything big enough to be seen from there, in its colour times its picture's
        if (tile < 1e5) {
          sub.computeBoundingSphere();
          if (sub.boundingSphere.radius >= 1.2) {
            const a = avgOf(m.map), fr = Math.round(255 * Math.min(1, Math.sqrt(c.r * (a ? a.r : 1)))), fg = Math.round(255 * Math.min(1, Math.sqrt(c.g * (a ? a.g : 1)))), fb = Math.round(255 * Math.min(1, Math.sqrt(c.b * (a ? a.b : 1))));
            const lg = new THREE.BufferGeometry(), fc = new Uint8Array(n * 3);
            for (let i = 0; i < n; i++) { fc[i * 3] = fr; fc[i * 3 + 1] = fg; fc[i * 3 + 2] = fb; }
            lg.setAttribute('position', sub.attributes.position); lg.setAttribute('normal', sub.attributes.normal); lg.setAttribute('color', new THREE.BufferAttribute(fc, 3, true));
            if (!far.has(cell)) far.set(cell, []);
            if (m.side !== THREE.BackSide) far.get(cell).push(lg);
            if (m.side !== THREE.FrontSide) { // the far-off mesh is one-sided: what shows from behind goes in again, turned round
              const P = sub.attributes.position.array, N = sub.attributes.normal.array, rp = new Float32Array(P.length), rn = new Float32Array(N.length);
              for (let i = 0; i < P.length; i += 9) for (let k = 0; k < 3; k++) {
                rp[i + k] = P[i + k]; rp[i + 3 + k] = P[i + 6 + k]; rp[i + 6 + k] = P[i + 3 + k];
                rn[i + k] = -N[i + k]; rn[i + 3 + k] = -N[i + 6 + k]; rn[i + 6 + k] = -N[i + 3 + k];
              }
              const bg = new THREE.BufferGeometry();
              bg.setAttribute('position', new THREE.BufferAttribute(rp, 3)); bg.setAttribute('normal', new THREE.BufferAttribute(rn, 3)); bg.setAttribute('color', lg.attributes.color);
              far.get(cell).push(bg);
            }
          }
        }
      }
      const cls = bake && tile < 1e5 ? arrClass(m) : 0;
      if (cls) { // its picture becomes a layer: say which, and fold the picture's own repeat into the corners
        const n = sub.attributes.position.count, L = arrLayer(cls, m.map), lay = new Uint16Array(n).fill(L), uv = sub.attributes.uv.array, t = m.map;
        if (t.repeat.x !== 1 || t.repeat.y !== 1 || t.offset.x !== 0 || t.offset.y !== 0) for (let i = 0; i < uv.length; i += 2) { uv[i] = uv[i] * t.repeat.x + t.offset.x; uv[i + 1] = uv[i + 1] * t.repeat.y + t.offset.y; }
        sub.setAttribute('layer', new THREE.BufferAttribute(lay, 1));
      }
      const look = cls ? bakeKey(m).replace(m.map.source.uuid, 'L' + cls).replace(`${m.map.repeat.x},${m.map.repeat.y}`, '') : bake ? bakeKey(m) : matKey(m);
      const key = `${look}#${o.castShadow ? 1 : 0}#${cell}`;
      if (!buckets.has(key)) buckets.set(key, { mat: m, cast: o.castShadow, geos: [], bake, cell, cls });
      buckets.get(key).geos.push(sub);
    }
    victims.push(o);
  });
  for (const o of victims) o.removeFromParent();
  // drop empty groups left behind
  const empties = [];
  group.traverse((o) => { if (o !== group && o.isGroup && o.children.length === 0) empties.push(o); });
  for (const e of empties) e.removeFromParent();
  const inv = new THREE.Matrix4().copy(group.matrixWorld).invert(); // (the geometry is already in world space: undo the group's own move)
  const near = new Map();
  for (const { mat: mat0, cast, geos, bake, cell, cls } of buckets.values()) {
    const merged = mergeGeometries(geos, false);
    if (!merged) continue;
    let mat = mat0;
    if (cls) mat = arrMaterial(mat0, cls);
    else if (bake) { mat = mat0.clone(); mat.color.set(0xffffff); mat.vertexColors = true; mat.flatShading = false; mat.roughness = rough2(mat0); mat.metalness = metal2(mat0); }
    const m = new THREE.Mesh(merged, mat);
    m.castShadow = cast;
    m.receiveShadow = true;
    m.matrixAutoUpdate = false;
    m.matrix.copy(inv);
    group.add(m);
    merged.computeBoundingSphere();
    m.userData.area = areaOf(merged);
    if (tile < 1e5) { MERGED.push(m); if (bake) { if (!near.has(cell)) near.set(cell, []); near.get(cell).push(m); } }
  }
  // the far-off mesh of each tile. Its colours are stored as square roots, which is near enough what the
  // screen does to them, so eight bits go as far in the dark as in the light; the material squares them back.
  for (const [cell, geos] of far) {
    const lod = mergeGeometries(geos, false);
    if (!lod || !near.has(cell)) continue;
    const nf = lod.attributes.normal.array, ni = new Int8Array(nf.length);
    for (let i = 0; i < nf.length; i++) ni[i] = Math.round(nf[i] * 127);
    lod.setAttribute('normal', new THREE.BufferAttribute(ni, 3, true));
    lod.computeBoundingSphere();
    const m = new THREE.Mesh(lod, farMat);
    m.matrixAutoUpdate = false; m.matrix.copy(inv); m.visible = false; m.userData.noCull = true;
    group.add(m);
    const T = { lod: m, near: near.get(cell), c: lod.boundingSphere.center.clone(), r: lod.boundingSphere.radius, far: false };
    for (const n of T.near) n.userData.tile = T;
    TILES.push(T);
  }
  return buckets.size;
}
