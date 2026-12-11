// zenit9980-armor v5 — Season 3 controller (rules s3.0.1)
// Draft: missile + mbt + drone + scout (12 pts). Same draft as v3.
// v5 changes (from replay audit of 3 losses, 7 Dec 2026):
//  - REPLAY FINDING: in all 3 losses our units SURVIVED but scored ~0.
//    MBT parked ~20 tiles from the hill the whole game (min hill dist 19.7,
//    0 ticks inside any objective radius), missile parked 15-35 tiles out,
//    scout oscillated at the 14-tile flee boundary and never capped
//    (game 2: scout min dist to ANY objective 17.8 tiles in 4722 ticks).
//    Enemy MBT sat alone on the hill farming 4/tick while we standoff-froze.
//    Root cause: (a) MBT/missile hold ideal range vs a visible focus and
//    never enter the 5-6 tile capture radius; (b) MBT ammo==0 + enemy within
//    25 tiles blocked resupply forever (parked decoy with an empty gun);
//    (c) scout's pickObjective always prefers the weight-4 centre even when
//    a heavy gun sits on it, so it flees forever instead of capping a flank.
//  - FIX 1 (contest push): when the focus is within 12 tiles of an
//    enemy-held/empty objective, the MBT drives ONTO it and holds there.
//    Merely being inside the radius makes it "contested" — the enemy scores
//    0 from it — even before the holder dies. Shoot-and-scoot disabled
//    while contesting (it would walk us off the objective).
//  - FIX 2 (resupply): ammo==0 resupply gate 25 tiles -> 10 tiles, so an
//    empty MBT goes home instead of parking forever at standoff range.
//  - FIX 3 (pickObjective): objectives guarded by a remembered heavy gun
//    (within 12 tiles) score x0.15, so idle units cap a free flank
//    instead of queuing for a guarded centre.
const FP = 65536;
const FULL = 4096;
const DRAFT = ["missile", "mbt", "drone", "scout"]; // test also: ["mbt","mbt","drone","scout"]

let rules, map, side, spawn, hill;
let mem = new Map(); // enemy id -> {x,y,kind,hpFrac,seen,vx,vy}
let blockedFor = {}; // unit id -> ticks blocked in a row
let scoot = {}; // unit id -> {x, y, until} shoot-and-scoot waypoint

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
// distance from point (px,py) to segment (ax,ay)-(bx,by)
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / len2;
  t = clamp(t, 0, 1);
  return dist(px, py, ax + t * dx, ay + t * dy);
}
// steer order toward a goal point, with obstacle fan; returns {steer, throttle}
function moveToward(u, gx, gy, speedFrac) {
  const spec = rules.units[u.kind];
  const want0 = angleTo(u.x, u.y, gx, gy);
  let want = want0;
  const offsets = [0, 341, -341, 683, -683, 1024, -1024, 1365, -1365];
  for (const off of offsets) {
    const a = (want0 + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 2, u.y + Math.sin(rad) * FP * 2)) { want = a; break; }
  }
  const d = angDiff(u.heading, want);
  const o = {};
  o.steer = clamp(Math.round((d / spec.turnRate) * FP), -FP, FP);
  o.throttle = Math.abs(d) > 512 ? Math.round(FP * 0.25) : Math.round(FP * (speedFrac ?? 1));
  if (u.blocked) { // back out and turn hard
    o.throttle = -FP;
    o.steer = FP;
  }
  return o;
}
function holdStill(u) { return { throttle: 0, steer: 0 }; }

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const cost = DRAFT.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && DRAFT.every(k => d.roster.includes(k)) ? DRAFT.slice() : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    const s = h.map.spawns[side];
    spawn = [s[0] * FP + FP / 2, s[1] * FP + FP / 2];
    hill = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    mem = new Map();
  },

  tick(o) {
    const now = o.tick;
    if (now < (rules.startupTicks || 0)) return { units: o.units.filter(u => u.alive).map(u => ({ id: u.id })) };
    // --- update contact memory (20 s = 400 ticks) ---
    for (const c of o.contacts) {
      const prev = mem.get(c.id);
      let vx = 0, vy = 0;
      if (prev && now > prev.seen) { vx = (c.x - prev.x) / (now - prev.seen); vy = (c.y - prev.y) / (now - prev.seen); }
      mem.set(c.id, { x: c.x, y: c.y, kind: c.kind, hpFrac: c.hpFrac, seen: now, vx, vy });
    }
    for (const [id, m] of mem) if (now - m.seen > 400) mem.delete(id);
    const enemies = [...mem.values()];
    const predict = (m, ticks) => [m.x + m.vx * ticks, m.y + m.vy * ticks];

    // --- pick focus target: value-weighted (missile/artillery/drone first), low hp, near ---
    const KIND_VALUE = { missile: 400, artillery: 400, drone: 350, mbt: 100, apc: 50, engineer: 50, scout: 0 };
    let focus = null, focusScore = Infinity;
    let airTarget = null, airScore = Infinity; // enemy drone for our scout to hunt
    let cx = 0, cy = 0, cn = 0;
    for (const u of o.units) if (u.alive) { cx += u.x; cy += u.y; cn++; }
    if (cn) { cx /= cn; cy /= cn; }
    for (const m of enemies) {
      if (now - m.seen > 100) continue;
      const d = dist(cx, cy, m.x, m.y);
      if (m.kind === "drone") {
        const s = m.hpFrac / 65536 * 500 + d / FP;
        if (s < airScore) { airScore = s; airTarget = m; }
        continue;
      }
      const s = m.hpFrac / 65536 * 1000 + d / FP - (KIND_VALUE[m.kind] || 0);
      if (s < focusScore) { focusScore = s; focus = m; }
    }

    // --- best objective to cap: highest weight per distance, skip ours-held ---
    function pickObjective(x, y) {
      let best = null, score = -1;
      for (const ob of o.objectives || []) {
        if (ob.owner === side && ob.state === "held") continue;
        if (ob.weight >= 3 && now < 500) continue; // centre locked until tick 500
        let s = ob.weight / (1 + dist(x, y, ob.x, ob.y) / FP);
        // v5: an objective guarded by a remembered heavy gun is a bad cap
        // target — go take a free flank instead of queuing for the centre.
        for (const m of enemies) {
          if (now - m.seen > 100) continue;
          if ((m.kind === "mbt" || m.kind === "missile" || m.kind === "artillery") && dist(m.x, m.y, ob.x, ob.y) < 12 * FP) { s *= 0.15; break; }
        }
        if (s > score) { score = s; best = ob; }
      }
      return best ? [best.x, best.y] : hill;
    }

    const units = [];
    const alive = o.units.filter(u => u.alive);
    const friendlies = alive;

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      if (u.blocked) blockedFor[u.id] = (blockedFor[u.id] || 0) + 1; else blockedFor[u.id] = 0;

      // --- dodge incoming artillery: run away from impact point ---
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 4 * FP) { dodge = inc; break; }
      }
      if (dodge) {
        const away = angleTo(dodge.x, dodge.y, u.x, u.y);
        const rad = (away / FULL) * 2 * Math.PI;
        const mv = moveToward(u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, 1);
        Object.assign(order, mv);
        units.push(order);
        continue;
      }

      // --- resupply: empty gun + no enemy near -> go home, park ---
      // v5: gate was 25 tiles — an enemy 15-20 tiles away blocked resupply
      // FOREVER, leaving a parked MBT with an empty gun. 10 tiles is enough:
      // only a point-blank brawl keeps us from going home.
      const needsAmmo = (u.ammo === 0);
      let nearEnemy = false;
      for (const m of enemies) if (now - m.seen < 100 && dist(u.x, u.y, m.x, m.y) < 10 * FP) { nearEnemy = true; break; }
      if (needsAmmo && !nearEnemy) {
        const dHome = dist(u.x, u.y, spawn[0], spawn[1]);
        if (dHome > 2 * FP) Object.assign(order, moveToward(u, spawn[0], spawn[1], 1));
        else Object.assign(order, holdStill(u));
        units.push(order);
        continue;
      }

      // --- per-kind behaviour ---
      if (u.kind === "drone") {
        // spotter: stay ~26 tiles from nearest remembered enemy, keep away from anti-air
        let threat = null, td = Infinity;
        for (const m of enemies) {
          if (now - m.seen > 100) continue;
          if (m.kind === "scout" || m.kind === "apc") {
            const d = dist(u.x, u.y, m.x, m.y);
            if (d < td) { td = d; threat = m; }
          }
        }
        if (threat && td < 12 * FP) {
          const away = angleTo(threat.x, threat.y, u.x, u.y);
          const rad = (away / FULL) * 2 * Math.PI;
          Object.assign(order, moveToward(u, u.x + Math.cos(rad) * FP * 8, u.y + Math.sin(rad) * FP * 8, 1));
        } else if (focus) {
          // hover 26 tiles from focus, on our side of it
          const d = dist(u.x, u.y, focus.x, focus.y);
          if (d > 30 * FP) Object.assign(order, moveToward(u, focus.x, focus.y, 1));
          else if (d < 20 * FP) {
            const away = angleTo(focus.x, focus.y, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            Object.assign(order, moveToward(u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, 1));
          } else Object.assign(order, holdStill(u));
        } else {
          const g = pickObjective(u.x, u.y);
          Object.assign(order, moveToward(u, g[0], g[1], 1));
        }
        units.push(order);
        continue;
      }

      if (u.kind === "scout") {
        // hunt enemy drone (only unit that can shoot air); else cap; flee from heavy guns
        let danger = null, dd = Infinity;
        for (const m of enemies) {
          if (now - m.seen > 100) continue;
          if (m.kind === "mbt" || m.kind === "missile" || m.kind === "artillery") {
            const d = dist(u.x, u.y, m.x, m.y);
            if (d < dd) { dd = d; danger = m; }
          }
        }
        if (airTarget && dist(u.x, u.y, airTarget.x, airTarget.y) < 30 * FP) {
          const [px, py] = predict(airTarget, 10);
          Object.assign(order, moveToward(u, px, py, 1));
        } else if (danger && dd < 14 * FP) {
          const away = angleTo(danger.x, danger.y, u.x, u.y);
          const rad = (away / FULL) * 2 * Math.PI;
          Object.assign(order, moveToward(u, u.x + Math.cos(rad) * FP * 8, u.y + Math.sin(rad) * FP * 8, 1));
        } else {
          const g = pickObjective(u.x, u.y);
          Object.assign(order, moveToward(u, g[0], g[1], 1));
        }
        // shoot: prefer drone in range, else nearest visible target (fixed gun rides hull)
        let tgt = null, tb = Infinity;
        for (const c of o.contacts) {
          const d = dist(u.x, u.y, c.x, c.y);
          if (d <= spec.gun.maxRange) {
            const score = c.kind === "drone" ? d - 100 * FP : d;
            if (score < tb) { tb = score; tgt = c; }
          }
        }
        if (tgt && u.reload === 0) {
          const want = angleTo(u.x, u.y, tgt.x, tgt.y);
          const dA = Math.abs(angDiff(u.heading, want));
          if (dA <= spec.gun.aimTolerance) order.fire = true;
        }
        units.push(order);
        continue;
      }

      if (u.kind === "missile") {
        // keep lock on focus; stay 25-35 tiles out; fire when locked
        if (focus) {
          const [px, py] = predict(focus, 50);
          const d = dist(u.x, u.y, px, py);
          if (d > 35 * FP) Object.assign(order, moveToward(u, px, py, 1));
          else if (d < 22 * FP) {
            const away = angleTo(px, py, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            Object.assign(order, moveToward(u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, 1));
          } else Object.assign(order, holdStill(u));
          // lock: send target id every tick; find live contact id for focus
          let cid = null;
          for (const c of o.contacts) if (Math.abs(c.x - focus.x) < FP && Math.abs(c.y - focus.y) < FP) { cid = c.id; break; }
          if (cid !== null) {
            order.target = cid;
            if (u.lockTarget === cid && u.lockTicks >= 50 && u.reload === 0 && u.ammo !== 0) order.fire = true;
          } else if (u.lockTarget) {
            order.target = u.lockTarget; // keep tracking last locked id
          }
        } else {
          const g = pickObjective(u.x, u.y);
          Object.assign(order, moveToward(u, g[0], g[1], 0.7));
        }
        units.push(order);
        continue;
      }

      if (u.kind === "artillery") {
        // long-range bombardment on remembered positions; keep 25-45 tiles out
        if (focus) {
          const [px, py] = predict(focus, 60); // ~3 s shell flight
          const d = dist(u.x, u.y, px, py);
          if (d > 45 * FP) Object.assign(order, moveToward(u, px, py, 1));
          else if (d < 15 * FP) {
            const away = angleTo(px, py, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            Object.assign(order, moveToward(u, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, 1));
          } else Object.assign(order, holdStill(u));
          if (u.reload === 0 && u.ammo !== 0 && d >= spec.gun.minRange && d <= spec.gun.maxRange) {
            order.fire = [Math.round(px), Math.round(py)];
          }
        } else {
          const g = pickObjective(u.x, u.y);
          Object.assign(order, moveToward(u, g[0], g[1], 0.7));
        }
        units.push(order);
        continue;
      }

      // mbt / apc / engineer: fight at ideal range, focus fire, avoid friendly fire
      const ideal = u.kind === "mbt" ? 19 : 12;
      if (focus) {
        // lead the target by shell flight time
        const dRaw = dist(u.x, u.y, focus.x, focus.y);
        const leadTicks = Math.round((dRaw / FP) / (spec.gun.shellSpeed / FP));
        const [px, py] = predict(focus, leadTicks);
        const d = dist(u.x, u.y, px, py);
        // v5 CONTEST: if the focus sits on/near an objective the enemy holds
        // (or an empty one), drive ONTO it instead of standing off at ideal
        // range. Being inside the radius makes it "contested" — the enemy
        // scores 0 from it — even before the holder dies. Skip this when a
        // friendly is already contesting (state "contested").
        let contest = null, contestD = Infinity;
        for (const ob of o.objectives || []) {
          if (ob.owner === side || ob.state === "contested") continue;
          const od = dist(px, py, ob.x, ob.y);
          if (od < contestD) { contestD = od; contest = ob; }
        }
        const contesting = contest !== null && contestD <= 12 * FP;
        // shoot-and-scoot: while reloading after a shot, move to a lateral waypoint
        const sc = scoot[u.id];
        if (contesting) {
          // hold the objective: drive to its centre, then park on it and
          // keep firing (halted = 0 dispersion). No scoot — it would walk
          // us off the objective and hand the points back.
          const dc = dist(u.x, u.y, contest.x, contest.y);
          if (dc > 3 * FP) Object.assign(order, moveToward(u, contest.x, contest.y, 1));
          else Object.assign(order, holdStill(u));
        } else if (u.kind === "mbt" && u.reload > 0 && sc && now < sc.until) {
          Object.assign(order, moveToward(u, sc.x, sc.y, 1));
        } else if (d > (ideal + 4) * FP) Object.assign(order, moveToward(u, px, py, 1));
        else if (d < (ideal - 6) * FP) {
          const away = angleTo(px, py, u.x, u.y);
          const rad = (away / FULL) * 2 * Math.PI;
          Object.assign(order, moveToward(u, u.x + Math.cos(rad) * FP * 5, u.y + Math.sin(rad) * FP * 5, 0.6));
        } else Object.assign(order, holdStill(u)); // halted = 0 dispersion
        // fire only if aimed, reloaded, in range, and no friendly in the firing lane
        if (u.reload === 0 && u.ammo !== 0 && d <= spec.gun.maxRange) {
          let laneClear = true;
          for (const f of friendlies) {
            if (f.id === u.id || f.kind === "drone") continue;
            if (segDist(f.x, f.y, u.x, u.y, px, py) < 1.2 * FP) { laneClear = false; break; }
          }
          if (laneClear) {
            order.aimAt = [Math.round(px), Math.round(py)];
            const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, px, py))) <= spec.gun.aimTolerance;
            if (aimed) {
              order.fire = true;
              if (u.kind === "mbt" && !contesting) { // pick scoot waypoint: 6 tiles perpendicular to enemy bearing
                // (skipped while contesting — scooting would walk us off the objective)
                const b = angleTo(u.x, u.y, px, py);
                const sideSign = (u.id % 2 === 0) ? 1 : -1;
                const sa = b + sideSign * 1024;
                const rad = (sa / FULL) * 2 * Math.PI;
                scoot[u.id] = { x: u.x + Math.cos(rad) * FP * 6, y: u.y + Math.sin(rad) * FP * 6, until: now + 70 };
              }
            }
          }
        }
      } else {
        const g = pickObjective(u.x, u.y);
        Object.assign(order, moveToward(u, g[0], g[1], 0.8));
      }
      units.push(order);
    }
    return { units };
  },
};
