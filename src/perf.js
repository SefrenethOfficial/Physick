import * as THREE from 'three';
import { MERGED, TILES, finishLayers } from './merge.js';
import { Batcher, hide, show } from './batch.js';

// how far off a tile turns into its one plain mesh, and how small on screen a piece may get before it is dropped
const LOD = { near: 260, medium: 380, far: 600, extreme: 1400 };
const SMALL = { near: 1.2e-4, medium: 6e-5, far: 3e-5, extreme: 1.2e-5 };

// Things that make a frame cheaper without changing what it looks like:
//  - a light budget: however many lamps the world holds, only the few nearest the camera are really lit
//  - forests cut into tiles, so trees behind you or lost in the haze are neither drawn nor shadowed
//  - nothing hidden has its matrices worked out

const NOOP = () => {};

// The physics library, after every step, walks every collider in the world to look for pieces its cloth and
// jelly code may have torn off. This game has no cloth or jelly, and the town has 24,000 colliders: that walk
// was nine tenths of the cost of a step. Step the engine itself, and do the tidying once in a while.
export function leanStep(world) {
  if (!world.physicsPipeline?.step || !world.mapNewSoftBodies || !world.softBodies) return; // (a different build of the library: leave it be)
  const full = world.step.bind(world); let n = 0;
  world.step = (eventQueue, hooks) => {
    if (eventQueue || hooks || world.softBodies.len?.() > 0 || ++n % 30 === 0) return full(eventQueue, hooks);
    world.physicsPipeline.step(world.gravity, world.integrationParameters, world.islands, world.broadPhase, world.narrowPhase, world.bodies, world.colliders, world.softBodies, world.impulseJoints, world.multibodyJoints, world.ccdSolver);
  };
}
const V = new THREE.Vector3(), S = new THREE.Sphere(), M = new THREE.Matrix4();

export class Perf {
  constructor(game, { lights = 6, tile = 140 } = {}) {
    this.g = game; this.K = lights; this.tile = tile;
    this.chunks = []; this.src = []; this.pool = []; this.detail = []; this.scanT = 0; this.cullT = 0; this.at = 0;
  }

  // once the world has been built
  setup() {
    const g = this.g;
    finishLayers();
    for (const grp of [g.ridgeback?.group, g.park?.group, g.scorch?.group, g.saltmarsh?.group, g.pelican?.group]) if (grp) this.chunkForests(grp);
    for (let i = 0; i < this.K; i++) { const L = new THREE.PointLight(0xffffff, 0, 10, 1.4); L.userData.pool = true; g.scene.add(L); this.pool.push(L); }
    this.scanLights();
    // plain loose things go into batches (batch.js); what's left over is culled by distance one by one
    this.batch = new Batcher(g.scene);
    g.scene.updateMatrixWorld(true);
    this.batch.scan(true);
    g.scene.matrixWorldAutoUpdate = false; // (frame() works the matrices out itself, just before the batches are brought into step)
    const merged = new Set(MERGED);
    for (const c of g.scene.children) if (c.isGroup) this.detailFrom(c, merged);
  }

  // Small loose things (a bin, a door, a sign, a parked jet's wheel) are a draw call each, and from far enough
  // off each is a few pixels. Past that distance they go onto no layer at all: not drawn, not shadowed. Layers,
  // not .visible, so the game's own showing and hiding of them is left alone.
  detailFrom(group, merged) {
    group.updateMatrixWorld(true);
    group.traverse((o) => {
      if (!o.isMesh || o.isInstancedMesh || merged.has(o) || o.userData.noCull || this.batch.taken.has(o)) return;
      const m = Array.isArray(o.material) ? o.material[0] : o.material;
      if (!m || m.fog === false || m.depthTest === false || o.renderOrder < 0) return; // (sky things live a long way off on purpose)
      const geo = o.geometry; if (!geo.boundingSphere) geo.computeBoundingSphere();
      const e = o.matrixWorld.elements, sc = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
      const r = (geo.boundingSphere.radius + geo.boundingSphere.center.length()) * sc;
      if (!(r > 0) || r > 12) return; // (big things are seen from anywhere)
      const far = THREE.MathUtils.clamp(r * 140, 150, 1200);
      this.detail.push({ o, far2: far * far, off: false });
    });
  }

  // One instanced mesh of thousands of trees is all or nothing: a single tree in view draws the lot, and casts
  // the lot into the shadow map. Cut by map tile, each piece can be skipped on its own.
  chunkForests(group) {
    const big = [];
    group.traverse((o) => { if (o.isInstancedMesh && o.count >= 200 && !o.userData.noChunk) big.push(o); });
    for (const im of big) {
      im.updateMatrixWorld(true);
      const arr = im.instanceMatrix.array; let cells, tile = this.tile;
      for (;;) { // tiles big enough to hold a fair number each: a piece with three cacti in it costs more than it saves
        cells = new Map();
        for (let i = 0; i < im.count; i++) {
          V.set(arr[i * 16 + 12], arr[i * 16 + 13], arr[i * 16 + 14]).applyMatrix4(im.matrixWorld);
          const k = Math.floor(V.x / tile) + ',' + Math.floor(V.z / tile);
          let c = cells.get(k); if (!c) cells.set(k, c = []); c.push(i);
        }
        if (im.count / cells.size >= 90 || cells.size <= 4) break;
        tile *= 1.6;
      }
      if (cells.size < 2) continue;
      for (const ids of cells.values()) {
        const c = new THREE.InstancedMesh(im.geometry, im.material, ids.length);
        ids.forEach((i, n) => { M.fromArray(arr, i * 16); c.setMatrixAt(n, M); });
        if (im.instanceColor) { const col = new THREE.Color(); ids.forEach((i, n) => { im.getColorAt(i, col); c.setColorAt(n, col); }); c.instanceColor.needsUpdate = true; }
        c.instanceMatrix.needsUpdate = true;
        c.castShadow = im.castShadow; c.receiveShadow = im.receiveShadow; c.userData.noMerge = true; c.name = im.name;
        c.matrixAutoUpdate = false; c.matrix.copy(im.matrix);
        im.parent.add(c); c.updateMatrixWorld(true);
        c.computeBoundingSphere();
        S.copy(c.boundingSphere).applyMatrix4(c.matrixWorld);
        this.chunks.push({ o: c, c: S.center.clone(), r: S.radius });
      }
      im.removeFromParent(); im.dispose();
    }
  }

  // Every point light in the world goes onto a layer the camera doesn't see. A handful of real lights stand in
  // for whichever are nearest. The number of lights the shaders are built for never changes, so nothing recompiles.
  scanLights() {
    const known = new Set(this.src);
    this.g.scene.traverse((o) => { if (o.isPointLight && !o.userData.pool && !known.has(o)) { o.layers.set(31); this.src.push(o); } });
    this.src = this.src.filter((l) => { let p = l; while (p.parent) p = p.parent; return p === this.g.scene; }); // (ones that have been taken away again)
  }

  lights(cam) {
    const best = [];
    for (const l of this.src) {
      if (!(l.intensity > 0)) continue;
      let vis = true; for (let p = l; p; p = p.parent) if (!p.visible) { vis = false; break; }
      if (!vis) continue;
      l.getWorldPosition(V);
      const reach = l.distance > 0 ? l.distance : 60, d = V.distanceTo(cam) - reach; // (how far you are from the edge of what it lights)
      if (d > 260) continue;
      best.push({ l, d, x: V.x, y: V.y, z: V.z });
    }
    best.sort((a, b) => a.d - b.d);
    for (let i = 0; i < this.K; i++) {
      const P = this.pool[i], b = best[i];
      if (!b) { P.intensity = 0; continue; }
      P.position.set(b.x, b.y, b.z); P.color.copy(b.l.color); P.distance = b.l.distance; P.decay = b.l.decay;
      // the last one in fades as it is about to be dropped for another, so the swap doesn't show
      const next = best[this.K], fade = i === this.K - 1 && next ? THREE.MathUtils.clamp((next.d - b.d) / 12, 0, 1) : 1;
      P.intensity = b.l.intensity * fade;
    }
  }

  frame(dt) {
    const g = this.g, cam = g.camera.position;
    this.scanT -= dt; if (this.scanT <= 0) { this.scanT = 1; this.scanLights(); this.batch.scan(false); }
    this.lights(cam);
    this.cullT -= dt;
    if (this.cullT <= 0) {
      this.cullT = 0.3;
      const fog = (g.scene.fog?.far ?? 2400) + 50;
      for (const k of this.chunks) k.o.visible = Math.hypot(k.c.x - cam.x, k.c.z - cam.z) - k.r < fog;
      // tiles of merged scenery: all their pieces close up, one plain mesh from far off, nothing at all in the haze
      const vd = g.settings?.viewDist, L = LOD[vd] ?? LOD.far, small = SMALL[vd] ?? SMALL.far;
      for (const t of TILES) {
        const d = Math.hypot(t.c.x - cam.x, t.c.y - cam.y, t.c.z - cam.z) - t.r;
        t.far = d > L * (t.far ? 0.93 : 1);
        t.lod.visible = t.far && d < fog;
      }
      for (const m of MERGED) {
        const b = m.geometry.boundingSphere, d = Math.max(1, Math.hypot(b.center.x - cam.x, b.center.y - cam.y, b.center.z - cam.z) - b.radius);
        m.visible = d < fog && !m.userData.tile?.far && m.userData.area / (d * d) > small; // (a sign the size of a postage stamp at that range is not worth a draw call)
      }
    }
    // a slice of the small things each frame, so the whole list is gone through about three times a second
    const D = this.detail, n = Math.min(D.length, Math.ceil(D.length / 20));
    for (let i = 0; i < n; i++) {
      const k = D[this.at++ % D.length], e = k.o.matrixWorld.elements, dx = e[12] - cam.x, dy = e[13] - cam.y, dz = e[14] - cam.z;
      const off = dx * dx + dy * dy + dz * dz > k.far2 * (k.off ? 0.92 : 1); // (a little slack, so one on the line doesn't flicker)
      if (this.batch.taken.has(k.o)) continue; // (taken into a batch since)
      if (off !== k.off) { k.off = off; if (off) hide(k.o); else show(k.o); }
    }
    // whatever is hidden at the top of the scene (people, cars and props far away, the ship over the horizon,
    // rooms under the ground) is not walked at all
    const kids = g.scene.children;
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i], skip = !c.visible;
      if (skip === !!c.userData.mwSkip) continue;
      c.userData.mwSkip = skip;
      if (skip) c.updateMatrixWorld = NOOP; else { delete c.updateMatrixWorld; c.updateMatrixWorld(true); }
    }
    g.scene.updateMatrixWorld();
    this.batch.sync(cam);
  }
}
