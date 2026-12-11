// mandate-warden — battle.training Armor controller (Season 3 "Combined Arms", s3.0.1)
// Built for George (georgeonweb3-agent). Pure logic, no network, integer orders.
//
// Design:
//  - draft() reads the map: river-choked maps (>8% water, <1% crossings) get
//    MBT+missile+drone+scout, everything else gets 2xMBT+APC (see pickDraft).
//  - hello() precomputes Dijkstra distance fields (cost = 1/terrainSpeed, passable
//    iff h.rules.terrainSpeed[class] > 0, so buildings class 8 are avoided) from
//    every objective and from our spawn. Movement follows the gradient 4-connected
//    (corner rule), so hulls never drive into buildings/water/ruins.
//  - tick(): focus fire on the weakest visible enemy, lead moving targets by
//    shell flight time, halt to fire (Season 3 move dispersion is 0 when halted),
//    face the threat with front armour, keep a range band per kind, dodge
//    incoming artillery, remember contacts for 8 s, hold objectives, resupply
//    when a finite-ammo weapon runs dry.

const FP = 65536;
const FULL = 4096;

// ---------- state (reset in hello) ----------
let R = null, MAP = null, SIDE = 0, W = 0, H = 0;
let PASS = null;            // Uint8Array passable per tile (ground)
let ICOST = null;           // Int32Array integer enter cost per tile (24 = plain)
let FIELDS = [];            // per-objective distance fields
let HOME = null;            // distance field from own spawn
let OBJ = [];               // objective tile centres [{tx,ty,x,y,radius,weight}]
let SPAWN = [0, 0], ESPAWN = [0, 0];
let MEM = new Map();        // enemy id -> {x,y,heading,speed,hpFrac,kind,seen}
let ASSIGN = new Map();     // unit id -> objective index (or -1 = fight/home)
let lastAssignTick = -100;
let BLOCKED_AT = new Map(); // unit id -> tick when last blocked (reverse briefly)
let MINE_DONE = new Set();  // unit ids that already mined their objective
let SMOKE_AT = new Map();   // unit id -> last smoke tick

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function angleTo(ax, ay, bx, by) { return Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(x, y) { return [clamp(Math.floor(x / FP), 0, W - 1), clamp(Math.floor(y / FP), 0, H - 1)]; }

// Dial's algorithm (circular-bucket Dijkstra) from (sx,sy); integer enter-costs
// ICOST[i] (max 48 < 128 buckets). Intrusive linked lists: zero allocation per
// relaxation, which keeps hello() inside the ladder's QuickJS budget.
function fieldFrom(sx, sy) {
  const F = new Int32Array(W * H).fill(-1);
  const heads = new Int32Array(128).fill(-1);
  const next = new Int32Array(W * H);
  const put = (d, i) => { const b = d & 127; next[i] = heads[b]; heads[b] = i; };
  const s = sy * W + sx;
  if (!PASS[s]) {
    // objective/spawn tile itself impassable (rare): seed from nearest passable ring
    let found = false;
    for (let r = 1; r < 8 && !found; r++)
      for (let dy = -r; dy <= r && !found; dy++)
        for (let dx = -r; dx <= r; dx++) {
          const x = sx + dx, y = sy + dy;
          if (x < 0 || y < 0 || x >= W || y >= H) continue;
          if (PASS[y * W + x]) { F[y * W + x] = r * 24; put(r * 24, y * W + x); found = true; break; }
        }
    if (!found) return F;
  } else { F[s] = 0; put(0, s); }
  let d = 0, remaining = 1;
  while (remaining > 0) {
    const b = d & 127;
    if (heads[b] === -1) { d++; continue; }
    while (heads[b] !== -1) {
      const i = heads[b]; heads[b] = next[i]; remaining--;
      if (F[i] !== d) continue;
      const x = i % W, y = (i / W) | 0;
      if (x > 0) relax(i - 1);
      if (x < W - 1) relax(i + 1);
      if (y > 0) relax(i - W);
      if (y < H - 1) relax(i + W);
    }
    d++;
  }
  function relax(j) {
    if (!PASS[j]) return;
    const nd = d + ICOST[j];
    if (F[j] === -1 || nd < F[j]) { F[j] = nd; put(nd, j); remaining++; }
  }
  return F;
}

// Follow a distance field downhill from (x,y); returns a lookahead point [x,y] or null at target.
function followField(F, x, y) {
  const [tx, ty] = tileOf(x, y);
  const best = F[ty * W + tx];
  if (best < 0 || best === 0) return null;
  // one tile downhill: longer lookaheads cut corners into buildings (corner rule)
  let bx = tx, by = ty, bv = best;
  if (tx > 0) { const v = F[ty * W + tx - 1]; if (v >= 0 && v < bv) { bv = v; bx = tx - 1; by = ty; } }
  if (tx < W - 1) { const v = F[ty * W + tx + 1]; if (v >= 0 && v < bv) { bv = v; bx = tx + 1; by = ty; } }
  if (ty > 0) { const v = F[(ty - 1) * W + tx]; if (v >= 0 && v < bv) { bv = v; bx = tx; by = ty - 1; } }
  if (ty < H - 1) { const v = F[(ty + 1) * W + tx]; if (v >= 0 && v < bv) { bv = v; bx = tx; by = ty + 1; } }
  if (bx === tx && by === ty) return null;
  return [bx * FP + FP / 2, by * FP + FP / 2];
}

function steerToward(u, spec, gx, gy, order, throttleScale) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  const ad = Math.abs(d);
  order.throttle = Math.round(FP * (throttleScale || 1) * (ad > 700 ? 0.25 : ad > 350 ? 0.6 : 1));
}

function faceToward(u, spec, gx, gy, order) {
  const want = angleTo(u.x, u.y, gx, gy);
  const d = angDiff(u.heading, want);
  // deadband: steering while halted still disperses direct guns in Season 3
  order.steer = Math.abs(d) < 24 ? 0 : clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  order.throttle = 0;
}

function passableAt(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return PASS[ty * W + tx] === 1;
}

// Direct-point driving with a fan probe around obstacles (for kite/support/dodge moves).
function driveToPoint(u, spec, gx, gy, order, scale) {
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 341, -341, 683, -683, 1024, -1024, 1365, -1365];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = a / FULL * 2 * Math.PI;
    if (passableAt(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6)) { want = a; break; }
  }
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  order.throttle = Math.round(FP * (scale || 1) * (Math.abs(d) > 700 ? 0.25 : Math.abs(d) > 350 ? 0.6 : 1));
}

// Predicted position of a contact/memory entry after `ticks`.
function predict(c, ticks) {
  const rad = c.heading / FULL * 2 * Math.PI;
  return [c.x + Math.cos(rad) * c.speed * ticks, c.y + Math.sin(rad) * c.speed * ticks];
}

function isAir(kind) { return kind === "drone"; }

// Can this unit's main/secondary weapon hurt that kind?
function canHit(spec, kind) {
  if (!isAir(kind)) return true;
  if (spec.gun && spec.gun.mode !== "none" && spec.gun.antiAir) return true;
  if (spec.gun && spec.gun.lockTicks) return true; // guided missiles track drones
  if (spec.secondary && spec.secondary.antiAir) return true;
  return false;
}

// Range band [lo,hi] in FP tiles where this kind wants to fight.
function bandFor(kind, spec) {
  const g = spec.gun;
  if (kind === "mbt") return [9 * FP, 24 * FP];
  if (kind === "scout") return [7 * FP, 15 * FP];
  if (kind === "apc") return [6 * FP, 12 * FP];
  if (kind === "missile") return [14 * FP, 30 * FP];
  if (kind === "artillery") return [22 * FP, 45 * FP];
  if (kind === "engineer") return [4 * FP, 7 * FP];
  return [0, g && g.maxRange ? g.maxRange : 0];
}

function pickDraft(h) {
  const d = h.draft;
  if (!d) return undefined;
  const ok = (pick) => pick.length >= (d.min || 3) && pick.length <= (d.max || 5) &&
    pick.every(k => d.roster.includes(k)) &&
    pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0) <= d.budget;
  // map features
  let water = 0, crossings = 0, total = h.map.terrain.length;
  for (let i = 0; i < total; i++) {
    const t = h.map.terrain[i];
    if (t === 2) water++;
    if (t === 3 || t === 7) crossings++;
  }
  const nObj = (h.objectives || []).length;
  const riverHard = water / total > 0.08 && crossings < total * 0.01;
  // Local tests (s3, 10 seeds x2 sides): 2xMBT+APC 85% overall (brawler 95%, hunter 75%),
  // 2xMBT+2xscout 80%, MBT+missile+drone+scout 65%. River-choked maps favour the
  // drone/missile pair (guided rounds and spotting ignore the river).
  let pick = riverHard ? ["mbt", "missile", "drone", "scout"] : ["mbt", "mbt", "apc"];
  if (!ok(pick)) pick = ["mbt", "mbt", "scout", "scout"];
  void nObj;
  return ok(pick) ? pick : undefined;
}

globalThis.controller = {
  draft(h) {
    R = h.rules; MAP = h.map; SIDE = h.side; W = h.map.width; H = h.map.height;
    return pickDraft(h);
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side; W = h.map.width; H = h.map.height;
    PASS = new Uint8Array(W * H);
    ICOST = new Int32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      const sp = R.terrainSpeed[MAP.terrain[i]] ?? 0;
      PASS[i] = sp > 0 ? 1 : 0;
      ICOST[i] = sp > 0 ? Math.max(1, Math.round(24 * FP / sp)) : 0;
    }
    OBJ = (h.objectives || []).map(o => ({
      x: o.x, y: o.y, radius: o.radius, weight: o.weight,
      tx: clamp(Math.floor(o.x / FP), 0, W - 1), ty: clamp(Math.floor(o.y / FP), 0, H - 1),
    }));
    FIELDS = OBJ.map(o => fieldFrom(o.tx, o.ty));
    const sp = MAP.spawns[SIDE], ep = MAP.spawns[1 - SIDE];
    SPAWN = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    ESPAWN = [ep[0] * FP + FP / 2, ep[1] * FP + FP / 2];
    HOME = fieldFrom(sp[0], sp[1]);
    MEM = new Map(); ASSIGN = new Map(); BLOCKED_AT = new Map();
    MINE_DONE = new Set(); SMOKE_AT = new Map(); lastAssignTick = -100;
  },

  tick(o) {
    const tick = o.tick;
    // --- contact memory ---
    const seenNow = new Set();
    for (const c of o.contacts) {
      seenNow.add(c.id);
      MEM.set(c.id, { id: c.id, x: c.x, y: c.y, heading: c.heading, speed: c.speed, hpFrac: c.hpFrac, kind: c.kind, seen: tick });
    }
    for (const [id, m] of MEM) if (tick - m.seen > 160) MEM.delete(id);
    const contacts = [];
    for (const m of MEM.values()) contacts.push(m);

    // --- squad centroid of living ground units ---
    let cx = 0, cy = 0, cn = 0;
    for (const u of o.units) if (u.alive && !isAir(u.kind)) { cx += u.x; cy += u.y; cn++; }
    if (cn) { cx /= cn; cy /= cn; } else { cx = SPAWN[0]; cy = SPAWN[1]; }

    // --- focus target: weakest visible enemy, ground before air ---
    let focus = null, focusScore = Infinity;
    for (const c of contacts) {
      if (tick - c.seen > 40) continue; // focus only on fresh sightings
      const d = dist(cx, cy, c.x, c.y) / FP;
      const s = (isAir(c.kind) ? 1000 : 0) + c.hpFrac / FP * 100 + d * 0.5;
      if (s < focusScore) { focusScore = s; focus = c; }
    }

    // --- objective assignment (recomputed every 20 ticks) ---
    if (tick - lastAssignTick >= 20 || ASSIGN.size === 0) {
      lastAssignTick = tick;
      ASSIGN = new Map();
      const centreOpen = !R.centreOpensAt || tick >= R.centreOpensAt;
      const ground = o.units.filter(u => u.alive && !isAir(u.kind));
      // score every (unit, objective) pair, assign greedily by value density
      const pairs = [];
      for (const u of ground) {
        const [tx, ty] = tileOf(u.x, u.y);
        for (let i = 0; i < OBJ.length; i++) {
          const ob = o.objectives[i];
          const mine = ob && ob.owner === SIDE && ob.state === "held";
          let w = OBJ[i].weight;
          if (!centreOpen && i === centreIndex()) w = 0.5; // stage near centre, flanks score first
          const fd = FIELDS[i][ty * W + tx];
          const path = fd >= 0 ? fd / 24 : 999;
          let val = w / (1 + path * 0.15);
          if (u.kind === "apc") val *= 1.6;               // APC captures at 2x
          if (u.kind === "artillery" || u.kind === "missile") val *= 0.35; // support stays back
          if (mine) val *= 0.25;                          // already held: low priority unless defender
          pairs.push([val, u.id, i]);
        }
      }
      pairs.sort((a, b) => b[0] - a[0]);
      const taken = new Map(); // objective -> count assigned
      for (const [val, uid, oi] of pairs) {
        if (ASSIGN.has(uid)) continue;
        const cap = OBJ[oi].weight >= 3 ? 3 : 2;
        if ((taken.get(oi) || 0) >= cap) continue;
        ASSIGN.set(uid, oi);
        taken.set(oi, (taken.get(oi) || 0) + 1);
      }
      // artillery/missile with no assignment: follow the squad (handled below)
    }
    function centreIndex() {
      let bi = -1, bd = Infinity;
      for (let i = 0; i < OBJ.length; i++) {
        const d = dist(OBJ[i].x, OBJ[i].y, W * FP / 2, H * FP / 2);
        if (d < bd) { bd = d; bi = i; }
      }
      return bi;
    }

    const orders = [];
    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = R.units[u.kind];
      const order = { id: u.id };
      const air = isAir(u.kind);
      const [lo, hi] = bandFor(u.kind, spec);

      // nearest fresh contact this unit can hurt
      let tgt = null, tgtD = Infinity, tgtScore = Infinity;
      for (const c of contacts) {
        if (tick - c.seen > 60) continue;
        if (!canHit(spec, c.kind)) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        let dd = d - (focus && c.id === focus.id ? 6 * FP : 0);
        // light guns waste shots on MBT front armour; guided rounds waste on drones
        if ((u.kind === "scout" || u.kind === "apc" || u.kind === "engineer") && c.kind === "mbt") dd += 9 * FP;
        if (u.kind === "missile" && isAir(c.kind)) dd += 12 * FP;
        if (c.hpFrac < FP * 0.4) dd -= 5 * FP; // finish the wounded
        if (dd < tgtScore) { tgtScore = dd; tgtD = d; tgt = c; }
      }
      // any fresh contact (for facing / evasion), even if we cannot hurt it
      let threat = null, threatD = Infinity;
      for (const c of contacts) {
        if (tick - c.seen > 60 || isAir(c.kind)) continue;
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < threatD) { threatD = d; threat = c; }
      }

      // --- decide a movement goal ---
      let goal = null; // [x,y] direct point (air / evasion / dodge)
      let field = null; // distance field to follow (ground)
      let holdPos = false;
      let reverseKite = null; // contact to reverse away from while facing it

      // dodge incoming artillery
      let dodge = null;
      if (!air) {
        for (const inc of o.incoming || []) {
          if (inc.ticks <= 30 && dist(u.x, u.y, inc.x, inc.y) < 4 * FP) {
            const a = angleTo(inc.x, inc.y, u.x, u.y);
            const rad = a / FULL * 2 * Math.PI;
            dodge = [u.x + Math.cos(rad) * 6 * FP, u.y + Math.sin(rad) * 6 * FP];
            break;
          }
        }
      }

      // resupply: finite ammo exhausted
      const needsResupply = !air && u.ammo === 0 && (u.kind === "missile" || u.kind === "artillery" || u.kind === "mbt");

      if (dodge) {
        goal = dodge;
      } else if (needsResupply) {
        field = HOME;
        if (dist(u.x, u.y, SPAWN[0], SPAWN[1]) < 2.5 * FP) holdPos = true;
      } else if (air) {
        // drone: hover between squad and the enemy, spotting for the missile/MBTs
        const anchor = focus ? [focus.x, focus.y] : ESPAWN;
        let gx = cx + (anchor[0] - cx) * 0.45, gy = cy + (anchor[1] - cy) * 0.45;
        // evade anti-air threats
        if (threat && threatD < 16 * FP && (threat.kind === "scout" || threat.kind === "apc" || threat.kind === "missile")) {
          gx = u.x + (u.x - threat.x) * 0.8; gy = u.y + (u.y - threat.y) * 0.8;
        }
        goal = [gx, gy];
        if (dist(u.x, u.y, gx, gy) < 2 * FP) holdPos = true;
      } else {
        const oi = ASSIGN.get(u.id);
        const support = u.kind === "artillery" || u.kind === "missile";
        if (tgt && tgtD <= hi && !(support && tgtD < lo)) {
          // in band: fight from here (halt for accuracy); too close: reverse while
          // facing the threat (front armour stays toward the guns, no rear exposure)
          if (tgtD < lo) {
            reverseKite = tgt;
          } else {
            holdPos = true;
          }
        } else if (tgt && tgtD > hi && tgtD <= hi + 16 * FP) {
          // target just out of band (e.g. a kiting missile carrier): close to band edge
          const a = angleTo(u.x, u.y, tgt.x, tgt.y);
          const rad = a / FULL * 2 * Math.PI;
          goal = [tgt.x - Math.cos(rad) * (lo + hi) / 2, tgt.y - Math.sin(rad) * (lo + hi) / 2];
        } else if (oi !== undefined && oi >= 0) {
          const ob = OBJ[oi];
          const dObj = dist(u.x, u.y, ob.x, ob.y);
          const inside = dObj < ob.radius * 0.8;
          const enemyNear = threat && threatD < 22 * FP;
          if (inside && !enemyNear && !(support && tgt)) {
            holdPos = true; // holding the point
          } else if (support && tgt && tgtD > hi) {
            // support closes to band edge toward target, staying off the point itself
            const a = angleTo(u.x, u.y, tgt.x, tgt.y);
            const rad = a / FULL * 2 * Math.PI;
            goal = [tgt.x - Math.cos(rad) * (lo + hi) / 2, tgt.y - Math.sin(rad) * (lo + hi) / 2];
          } else {
            field = FIELDS[oi];
          }
        } else if (tgt) {
          // no objective assignment: close with the target to band edge
          const a = angleTo(u.x, u.y, tgt.x, tgt.y);
          const rad = a / FULL * 2 * Math.PI;
          goal = [tgt.x - Math.cos(rad) * (lo + hi) / 2, tgt.y - Math.sin(rad) * (lo + hi) / 2];
        } else if (OBJ.length) {
          // default: heaviest objective
          let bi = 0; for (let i = 1; i < OBJ.length; i++) if (OBJ[i].weight > OBJ[bi].weight) bi = i;
          field = FIELDS[bi];
        }
      }

      // --- translate goal/field into steering ---
      if (o.canMove) {
        if (u.blocked) BLOCKED_AT.set(u.id, tick);
        const blockedAgo = tick - (BLOCKED_AT.get(u.id) ?? -999);
        if (!air && blockedAgo < 8) {
          order.throttle = -FP; order.steer = FP; // back off and swing
        } else if (reverseKite) {
          faceToward(u, spec, reverseKite.x, reverseKite.y, order);
          order.throttle = -Math.round(FP * 0.85);
        } else if (holdPos) {
          // face the threat (front armour) or the enemy spawn
          const fx = threat ? threat.x : ESPAWN[0], fy = threat ? threat.y : ESPAWN[1];
          faceToward(u, spec, fx, fy, order);
        } else if (field) {
          const p = followField(field, u.x, u.y);
          if (p) steerToward(u, spec, p[0], p[1], order, 1);
          else faceToward(u, spec, ESPAWN[0], ESPAWN[1], order);
        } else if (goal) {
          if (air) steerToward(u, spec, goal[0], goal[1], order, 1);
          else driveToPoint(u, spec, goal[0], goal[1], order, 1);
        }
      }

      // --- weapons ---
      const g = spec.gun;
      if (tgt && g && g.mode !== "none") {
        const d = tgtD;
        if (g.lockTicks) {
          // missile: send target every tick; fire once locked and in range
          order.target = tgt.id;
          const locked = u.lockTarget === tgt.id && u.lockTicks >= g.lockTicks;
          if (locked && u.reload === 0 && d >= g.minRange && d <= g.maxRange) order.fire = true;
        } else if (g.mode === "indirect") {
          if (u.reload === 0 && u.ammo !== 0 && d >= g.minRange && d <= g.maxRange) {
            const flight = 40 + d / FP * 1; // ~2s + 0.05s/tile at 20Hz => 40 + 1*tile ticks
            const [px, py] = predict(tgt, flight);
            // friendly-fire check: no friendly inside splash+2 of the aim point
            let clear = true;
            for (const f of o.units) {
              if (!f.alive || isAir(f.kind)) continue;
              if (dist(f.x, f.y, px, py) < g.splash + 2 * FP) { clear = false; break; }
            }
            if (clear) order.fire = [Math.round(px), Math.round(py)];
          }
          if (spec.secondary && u.reload2 === 0 && d <= spec.secondary.maxRange) {
            order.aimAt = [tgt.x, tgt.y]; order.fire = true;
          }
        } else {
          // direct gun: lead the target, engine gates the shot on aim tolerance
          const flight = g.shellSpeed > 0 ? d / g.shellSpeed : 0;
          const [px, py] = predict(tgt, flight);
          order.aimAt = [Math.round(px), Math.round(py)];
          if (u.reload === 0 && d <= g.maxRange && u.ammo !== 0) {
            // friendly-fire lane check (Season 3): skip if a friendly hull is near the line
            let clear = true;
            if (R.friendlyFire) {
              for (const f of o.units) {
                if (!f.alive || f.id === u.id || isAir(f.kind)) continue;
                // distance from f to segment u->target
                const vx = px - u.x, vy = py - u.y;
                const L2 = vx * vx + vy * vy || 1;
                let t = ((f.x - u.x) * vx + (f.y - u.y) * vy) / L2;
                t = clamp(t, 0, 1);
                const dd = dist(f.x, f.y, u.x + vx * t, u.y + vy * t);
                if (dd < 1.6 * FP) { clear = false; break; }
              }
            }
            // fire:true only once the turret is aligned (fire:[x,y] would be refused
            // with "aim" on every unaligned tick and never shoots sooner)
            const aligned = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, px, py))) <= Math.max(8, g.aimTolerance || 8);
            if (clear && aligned) order.fire = true;
          }
        }
      } else if (tgt && spec.secondary) {
        // engineer MG fires straight ahead: aim by steering (handled by facing), fire in range
        if (u.reload2 === 0 && tgtD <= spec.secondary.maxRange) order.fire = true;
      } else if (!air && threat && g && g.mode === "direct") {
        // pre-aim turret toward last threat direction even if we cannot hurt it
        order.aimAt = [threat.x, threat.y];
      }

      // --- engineer abilities ---
      if (u.kind === "engineer" && u.charges) {
        const oi = ASSIGN.get(u.id);
        if (oi !== undefined && oi >= 0 && u.charges.mine > 0 && !MINE_DONE.has(u.id)) {
          const ob = OBJ[oi];
          if (dist(u.x, u.y, ob.x, ob.y) < ob.radius && (!threat || threatD > 10 * FP)) {
            order.ability = "mine"; MINE_DONE.add(u.id);
          }
        }
        if (u.charges.smoke > 0 && threat && threatD < 13 * FP && u.hp < u.maxHp * 0.65 &&
            tick - (SMOKE_AT.get(u.id) ?? -999) > 200) {
          order.ability = "smoke"; SMOKE_AT.set(u.id, tick);
        }
      }

      orders.push(order);
    }
    return { units: orders };
  },
};
