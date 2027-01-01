import * as THREE from 'three';

// A city of loose things: a limb, a wheel, a chair, a shelf, a door. Each is an object the game moves, shows
// and hides as it likes, and each costs a draw call. Here every plain one is drawn through a few big batches
// instead: the object itself stays exactly where it was for the game's purposes, but goes onto no layer, and a
// stand-in in the batch is kept in step with where it is, whether it shows, and what colour it is.
// Anything with a picture on it, glass, or a glow is left to draw the ordinary way.

const PROTO_OBC = THREE.Material.prototype.onBeforeCompile;

// How an object is kept from drawing while the game goes on treating it as there. Not .visible (the game owns
// that), and not by clearing its layer mask either: a copy made of the object would be cleared too, and a copy
// is how a person becomes a ragdoll, so the body vanished. The object is given a set of layers that answers
// "no" to every camera but still holds the real mask, which is all a copy takes from it.
class Hidden extends THREE.Layers { test() { return false; } }
export function hide(o) { if (o.layers instanceof Hidden) return; const h = new Hidden(); h.mask = o.layers.mask; h.real = o.layers; o.layers = h; }
export function show(o) { if (o.layers instanceof Hidden) o.layers = o.layers.real; }
const r2 = (m) => (m.roughness < 0.55 ? 0.4 : 0.85), m2 = (m) => (m.metalness < 0.5 ? 0 : 0.8);
const lit = (c) => c && (c.r !== 0 || c.g !== 0 || c.b !== 0);

function plain(m) {
  return m && m.isMeshStandardMaterial && !m.isMeshPhysicalMaterial && !(m.map && (m.map.isVideoTexture || m.map.userData.live)) && !m.transparent && m.opacity === 1 && !lit(m.emissive) && !m.emissiveMap && !m.normalMap && !m.roughnessMap && !m.metalnessMap
    && !m.alphaMap && !m.aoMap && !m.bumpMap && !m.envMap && m.visible !== false && m.fog !== false && m.depthTest && m.depthWrite && m.colorWrite && !m.wireframe && !(m.alphaTest > 0)
    && !m.polygonOffset && m.onBeforeCompile === PROTO_OBC && !m.userData.keepColor && m.blending === THREE.NormalBlending;
}

function eligible(o) {
  if (!o.isMesh || o.isInstancedMesh || o.isSkinnedMesh || o.isBatchedMesh || o.userData.noBatch || o.layers instanceof Hidden || o.renderOrder !== 0) return false;
  if (Array.isArray(o.material) || !plain(o.material)) return false;
  const g = o.geometry;
  if (!g?.attributes.position || !g.attributes.normal || g.morphAttributes.position) return false;
  if ((o.material.map && !g.attributes.uv) || (o.material.vertexColors && !g.attributes.color)) return false;
  if (g.attributes.position.count > 6000 || g.attributes.position.isInterleavedBufferAttribute) return false; // (big one-off shapes gain nothing)
  return true;
}

// the same shape made twice is the same shape: find it by what it holds, not by which object holds it
function shapeKey(g) {
  if (g.userData.shapeKey) return g.userData.shapeKey;
  const p = g.attributes.position.array, ix = g.index?.array;
  let h = 2166136261 >>> 0;
  const f = new Float32Array(1), u = new Uint32Array(f.buffer);
  for (let i = 0; i < p.length; i++) { f[0] = p[i]; h = Math.imul(h ^ u[0], 16777619) >>> 0; }
  if (ix) for (let i = 0; i < ix.length; i += 7) h = Math.imul(h ^ ix[i], 16777619) >>> 0;
  const col = g.attributes.color?.array; // (two cars are the same shape in different paint)
  if (col) for (let i = 0; i < col.length; i += 3) { f[0] = col[i] + col[i + 1] * 3 + col[i + 2] * 7; h = Math.imul(h ^ u[0], 16777619) >>> 0; }
  return (g.userData.shapeKey = `${p.length}:${ix ? ix.length : 0}:${h}`);
}

function stripped(g, uv, col) {
  const s = g.index ? g.toNonIndexed() : g, out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(new Float32Array(s.attributes.position.array), 3));
  out.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(s.attributes.normal.array), 3));
  if (uv) out.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(s.attributes.uv.array), 2));
  if (col) { const c = s.attributes.color, a = new Float32Array(c.count * 3); for (let i = 0; i < c.count; i++) { a[i * 3] = c.getX(i); a[i * 3 + 1] = c.getY(i); a[i * 3 + 2] = c.getZ(i); } out.setAttribute('color', new THREE.BufferAttribute(a, 3)); }
  return out;
}
const lookOf = (o) => { const m = o.material; return [r2(m), m2(m), m.flatShading ? 1 : 0, m.side, o.castShadow ? 1 : 0, o.receiveShadow ? 1 : 0, m.map ? m.map.uuid : '', m.vertexColors ? 1 : 0].join('|'); };

const SMALLFAR = (r) => THREE.MathUtils.clamp(r * 140, 150, 1200);

export class Batcher {
  constructor(scene) {
    this.scene = scene;
    this.batches = new Map(); // look -> batch
    this.roots = new Map(); // top-level object -> { root, list, on, gone }
    this.taken = new WeakSet(); // every object drawn through a batch
    this.ok = true;
  }

  batchFor(o) {
    const m = o.material, key = lookOf(o);
    let B = this.batches.get(key);
    if (!B) {
      const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: r2(m), metalness: m2(m), flatShading: m.flatShading, side: m.side, map: m.map || null, vertexColors: !!m.vertexColors });
      B = { key, mat, bm: null, shapes: new Map(), nInst: 0, maxInst: m.map ? 64 : 512, nVert: 0, maxVert: m.map ? 8000 : 40000, cast: o.castShadow, recv: o.receiveShadow, uv: !!m.map, col: !!m.vertexColors };
      B.bm = new THREE.BatchedMesh(B.maxInst, B.maxVert, B.maxVert * 2, mat);
      B.bm.frustumCulled = false; B.bm.sortObjects = false; B.bm.castShadow = B.cast; B.bm.receiveShadow = B.recv;
      B.bm.userData.noCull = B.bm.userData.noMerge = B.bm.userData.noBatch = true; B.bm.name = 'batch';
      this.scene.add(B.bm);
      this.batches.set(key, B);
    }
    return B;
  }

  add(o, root) {
    const B = this.batchFor(o), g = o.geometry, sk = shapeKey(g);
    let gid = B.shapes.get(sk);
    if (gid === undefined) {
      const s = stripped(g, B.uv, B.col), n = s.attributes.position.count;
      if (B.nVert + n > B.maxVert) { B.maxVert = Math.max(B.maxVert * 2, B.nVert + n + 50000); B.bm.setGeometrySize(B.maxVert, B.maxVert * 2); }
      gid = B.bm.addGeometry(s); B.nVert += n;
      B.shapes.set(sk, gid);
    }
    if (B.nInst + 1 > B.maxInst) { B.maxInst *= 2; B.bm.setInstanceCount(B.maxInst); }
    const id = B.bm.addInstance(gid); B.nInst++;
    B.bm.setVisibleAt(id, false);
    if (!g.boundingSphere) g.computeBoundingSphere();
    const e = o.matrixWorld.elements, sc = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
    const r = (g.boundingSphere.radius + g.boundingSphere.center.length()) * sc, far = r > 12 ? Infinity : SMALLFAR(r);
    const E = { o, B, id, vis: false, hex: -1, mat: o.material, m: new Float32Array(16), far2: far * far, dead: false };
    hide(o); this.taken.add(o);
    let R = this.roots.get(root);
    if (!R) this.roots.set(root, R = { root, list: [], on: false, gone: 0 });
    R.list.push(E);
  }

  drop(E) {
    if (E.dead) return;
    E.dead = true; show(E.o); this.taken.delete(E.o); E.o.userData.noBatch = true; // (it changed its nature once: leave it alone from now on)
    E.B.bm.setVisibleAt(E.id, false); E.B.bm.deleteInstance(E.id); E.B.nInst--;
  }

  // look for plain loose things not yet taken in (all of them the first time; after that only under what's showing)
  scan(all) {
    if (!this.ok) return;
    try {
      const found = [];
      for (const root of this.scene.children) {
        if (root.userData.noBatch || root.isBatchedMesh || root.isLight || root.isSprite || root.isPoints || root.isLine) continue;
        if (!all && !root.visible) continue;
        root.traverse((o) => { if (eligible(o)) found.push(o, root); });
      }
      // a picture shared by only a couple of things isn't worth a batch of its own
      const count = new Map();
      for (let i = 0; i < found.length; i += 2) if (found[i].material.map) { const k = lookOf(found[i]); count.set(k, (count.get(k) || 0) + 1); }
      for (let i = 0; i < found.length; i += 2) { const o = found[i]; if (!o.material.map || this.batches.has(lookOf(o)) || count.get(lookOf(o)) >= 4) this.add(o, found[i + 1]); }
      for (const [root, R] of this.roots) { // whatever has been taken out of the world for good
        if (root.parent === this.scene) { R.gone = 0; continue; }
        if (++R.gone < 3) continue;
        for (const E of R.list) { if (!E.dead) { E.dead = true; show(E.o); this.taken.delete(E.o); E.B.bm.deleteInstance(E.id); E.B.nInst--; } }
        this.roots.delete(root);
      }
    } catch (err) { this.fail(err); }
  }

  // something went wrong in here: put everything back the way it was and step aside for good
  fail(err) {
    console.warn('batching off:', err);
    this.ok = false;
    for (const R of this.roots.values()) for (const E of R.list) if (!E.dead) { show(E.o); this.taken.delete(E.o); }
    for (const B of this.batches.values()) { B.bm.removeFromParent(); B.bm.dispose(); }
    this.roots.clear(); this.batches.clear();
  }

  // every frame, once the world's matrices are up to date
  sync(cam) {
    if (!this.ok) return;
    try {
      for (const R of this.roots.values()) {
        const root = R.root, list = R.list;
        if (!root.visible || root.parent !== this.scene) {
          if (R.on) { R.on = false; for (const E of list) if (E.vis && !E.dead) { E.vis = false; E.B.bm.setVisibleAt(E.id, false); } }
          continue;
        }
        R.on = true;
        let dead = 0;
        for (let i = 0; i < list.length; i++) {
          const E = list[i];
          if (E.dead) { dead++; continue; }
          const o = E.o, m = o.material;
          if (m !== E.mat) { if (Array.isArray(m) || !plain(m) || lookOf(o) !== E.B.key) { this.drop(E); continue; } E.mat = m; }
          else if (m.transparent || (m.map || null) !== E.B.mat.map || lit(m.emissive) || m.opacity !== 1 || m.visible === false) { this.drop(E); continue; }
          let vis = o.visible, p = o;
          let moved = false;
          while (vis && p !== root) { p = p.parent; if (!p) { vis = false; break; } if (p === this.scene) { moved = true; break; } if (!p.visible) vis = false; }
          if (moved) { E.dead = true; show(o); this.taken.delete(o); E.B.bm.setVisibleAt(E.id, false); E.B.bm.deleteInstance(E.id); E.B.nInst--; continue; } // (it has been moved to another part of the world: let go, and the next look round takes it in again where it is now)
          const el = o.matrixWorld.elements;
          if (vis && E.far2 !== Infinity) { const dx = el[12] - cam.x, dy = el[13] - cam.y, dz = el[14] - cam.z; if (dx * dx + dy * dy + dz * dz > E.far2) vis = false; }
          if (vis !== E.vis) { E.vis = vis; E.B.bm.setVisibleAt(E.id, vis); }
          if (!vis) continue;
          const c = E.m;
          if (el[12] !== c[12] || el[13] !== c[13] || el[14] !== c[14] || el[0] !== c[0] || el[5] !== c[5] || el[10] !== c[10] || el[1] !== c[1] || el[2] !== c[2] || el[4] !== c[4] || el[6] !== c[6] || el[8] !== c[8] || el[9] !== c[9]) {
            c.set(el);
            if (o.matrixWorld.determinant() < 0) { this.drop(E); continue; } // (a mirrored thing would show its inside)
            E.B.bm.setMatrixAt(E.id, o.matrixWorld);
          }
          const hex = m.color.getHex();
          if (hex !== E.hex) { E.hex = hex; E.B.bm.setColorAt(E.id, m.color); }
        }
        if (dead > 64 && dead > list.length / 2) R.list = list.filter((E) => !E.dead);
      }
    } catch (err) { this.fail(err); }
  }
}
