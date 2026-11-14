import { DEFAULT_RULES as R } from '../core/rules.mjs?v=0b59465374724ba7';
import { clockReachable, directReachable } from './clock-bound.mjs?v=0b59465374724ba7';

function shortestPaths(source, n) {
  const d = Float64Array.from(source);
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) for (let j = 0; j < n; j++)
    d[i * n + j] = Math.min(d[i * n + j], d[i * n + k] + d[k * n + j]);
  return d;
}

export function pairSequences(a, b, firstOnly = false) {
  const A = 2 * a, B = 2 * b;
  if (a === b) return [[A, A + 1]];
  const seq = [[A, A + 1, B, B + 1], [A, B, A + 1, B + 1], [A, B, B + 1, A + 1]];
  return firstOnly ? seq : [...seq, ...pairSequences(b, a, true)];
}

/** Necessary conditions, NOT a replacement for the simulator.
 * Use shortest-path driving time, omit service, allow rest to overlap any idle time,
 * and impose only an aggregate lower bound on mandatory rest/break time. Thus a rejected
 * sequence is impossible, but an accepted sequence can still be infeasible in reality.
 * Floyd-Warshall keeps the bounds safe even when matrix rounding breaks the triangle rule.
 */
export class Feasibility {
  constructor(scn) {
    this.scn = scn;
    this.drive = shortestPaths(scn.drive, scn.nC);
    this.km = shortestPaths(scn.dist, scn.nC);
    this.windowed = Array.from({ length: scn.nO }, (_, o) => o).filter(o => scn.oPF[o] >= 0 || scn.oDF[o] >= 0);
    this.allowed = Array.from({ length: scn.nO }, (_, o) =>
      Array.from({ length: scn.nT }, (_, k) => k).filter(k => scn.compat[k * scn.nO + o] &&
        (scn.oPF[o] < 0 && scn.oDF[o] < 0 || (this.possible(k, [2 * o, 2 * o + 1]) &&
          (directReachable(scn, k, o) || clockReachable(scn, this.drive, k, o) !== false)))));
    this.conflicts = new Set();
    for (const a of this.windowed) for (const b of this.windowed) if (a < b) {
      for (const k of this.allowed[a]) if (this.allowed[b].includes(k) &&
          !pairSequences(a, b).some(seq => this.possible(k, seq))) this.conflicts.add(`${a},${b},${k}`);
    }
  }

  possible(k, stops, { maxLate = R.maxLateMin } = {}) {
    const s = this.scn;
    let city = s.tStart[k], drive = 0, time = 0, load = 0;
    for (const code of stops) {
      const o = code >> 1, delivery = code & 1, target = delivery ? s.oD[o] : s.oP[o];
      if (!s.compat[k * s.nO + o]) return false;
      const leg = this.drive[city * s.nC + target];
      drive += leg;
      const rests = Math.max(0, Math.ceil(drive / R.restAfterMin) - 1);
      // A daily rest also satisfies the break at that boundary. No pause is required
      // after the final arrival. Earlier rests cannot lower this total stationary time.
      const breaks = Math.max(0, Math.ceil(drive / R.breakAfterMin) - 1) - rests;
      time = Math.max(time + leg, drive + rests * R.restMin + breaks * R.breakMin);
      const from = delivery ? s.oDF[o] : s.oPF[o], to = delivery ? s.oDT[o] : s.oPT[o];
      if (from >= 0) {
        if (time > to + maxLate) return false;
        time = Math.max(time, from);
      }
      load += (delivery ? -1 : 1) * s.oW[o];
      if (load < 0 || load > s.tCap[k]) return false;
      city = target;
    }
    return true;
  }

  conflict(a, b, k) { return this.conflicts.has(`${Math.min(a, b)},${Math.max(a, b)},${k}`); }

  /** Solve the pairwise assignment relaxation. A capped search returns the trivial safe
   * upper bound, never its incumbent as if that were a proof of optimality. */
  upperBound(weighted = false, maxNodes = 100000, excluded = new Set(), excludedTrucks = new Set()) {
    const s = this.scn, orders = this.windowed.filter(o => !excluded.has(o)).sort((a, b) => this.allowed[a].length - this.allowed[b].length || s.oVal[b] - s.oVal[a]);
    const weights = orders.map(o => weighted ? s.oVal[o] : 1), remaining = new Float64Array(orders.length + 1);
    for (let i = orders.length - 1; i >= 0; i--) remaining[i] = remaining[i + 1] + weights[i];
    const assigned = Array.from({ length: s.nT }, () => []);
    let best = 0, nodes = 0, exhausted = false;
    const visit = (i, score) => {
      if (exhausted || score + remaining[i] <= best + 1e-9) return;
      if (++nodes > maxNodes) { exhausted = true; return; }
      if (i === orders.length) { best = score; return; }
      const o = orders[i];
      for (const k of this.allowed[o]) {
        if (excludedTrucks.has(k)) continue;
        if (assigned[k].some(a => this.conflict(a, o, k))) continue;
        assigned[k].push(o); visit(i + 1, score + weights[i]); assigned[k].pop();
      }
      visit(i + 1, score);
    };
    visit(0, 0);
    const outside = weighted ? s.valueTotal - this.windowed.reduce((sum, o) => sum + s.oVal[o], 0) : s.nO - this.windowed.length;
    return { upperBound: outside + (exhausted ? remaining[0] : best), complete: !exhausted, nodes };
  }

  report(plan = {}) {
    const s = this.scn, count = this.upperBound(), value = this.upperBound(true);
    const forcedEmpty = [];
    for (const o of this.windowed) {
      if (this.allowed[o].length !== 1) continue;
      const k = this.allowed[o][0], first = [];
      for (let a = 0; a < s.nO; a++) {
        if (!s.compat[k * s.nO + a]) continue;
        if (pairSequences(a, o, true).some(seq => this.possible(k, seq))) {
          first.push({ order: s.orders[a].id, emptyKm: this.km[s.tStart[k] * s.nC + s.oP[a]] });
        }
      }
      const km = first.length ? Math.min(...first.map(x => x.emptyKm)) : 0;
      if (km > 0) forcedEmpty.push({ order: s.orders[o].id, truck: s.trucks[k].id, minimumEmptyKm: km, possibleFirstOrders: first.map(x => x.order) });
    }
    const byTruck = new Map();
    for (const entry of forcedEmpty) byTruck.set(entry.truck, Math.max(byTruck.get(entry.truck) ?? 0, entry.minimumEmptyKm));
    const minimumEmptyKmForFullFulfillment = [...byTruck.values()].reduce((a, b) => a + b, 0);
    let scoreUpperBound = 500 + 500 * value.upperBound / s.valueTotal;
    if (count.upperBound === s.nO && minimumEmptyKmForFullFulfillment > 0) {
      // If all orders are fulfilled, maximizing the relaxed cost/CO2 and loaded-ratio
      // terms over total km peaks at referenceKm. Otherwise at least min(value) is lost.
      const all = Math.max(650, 1000 - 150 * minimumEmptyKmForFullFulfillment / s.refKmAll);
      const partial = 1000 - 500 * Math.min(...s.oVal) / s.valueTotal;
      scoreUpperBound = Math.min(scoreUpperBound, Math.max(all, partial));
    }
    // If reaching the maximum value requires specific orders, include the empty departure
    // they force. Cover the alternative (omitting any such order) with its own value bound.
    const requiredForMaximumValue = [];
    for (const entry of forcedEmpty) {
      const without = this.upperBound(true, 100000, new Set([s.orderIndex.get(entry.order)]));
      if (without.upperBound < value.upperBound - 1e-9) requiredForMaximumValue.push({ ...entry, valueUpperBoundWithout: without.upperBound });
    }
    const requiredByTruck = new Map();
    for (const entry of requiredForMaximumValue) requiredByTruck.set(entry.truck, Math.max(requiredByTruck.get(entry.truck) ?? 0, entry.minimumEmptyKm));
    const requiredActiveTrucks = [];
    for (let k = 0; k < s.nT; k++) {
      const first = s.orders.map((_, o) => o).filter(o => s.compat[k * s.nO + o]);
      if (!first.length) continue;
      const empty = Math.min(...first.map(o => this.km[s.tStart[k] * s.nC + s.oP[o]]));
      if (empty <= 0) continue;
      const without = this.upperBound(true, 100000, new Set(), new Set([k]));
      if (without.upperBound >= value.upperBound - 1e-9) continue;
      requiredActiveTrucks.push({ truck: s.trucks[k].id, minimumEmptyKm: empty, valueUpperBoundWithout: without.upperBound });
      requiredByTruck.set(s.trucks[k].id, Math.max(requiredByTruck.get(s.trucks[k].id) ?? 0, empty));
    }
    const minimumEmptyKmAtMaximumValue = [...requiredByTruck.values()].reduce((a, b) => a + b, 0);
    if (requiredByTruck.size && count.upperBound > 0) {
      const reference = s.refKmAll * count.upperBound / s.nO;
      const withAll = 500 * value.upperBound / s.valueTotal + Math.max(150, 500 - 150 * minimumEmptyKmAtMaximumValue / reference);
      const withoutOne = Math.max(...[...requiredForMaximumValue, ...requiredActiveTrucks].map(e => 500 + 500 * e.valueUpperBoundWithout / s.valueTotal));
      scoreUpperBound = Math.min(scoreUpperBound, Math.max(withAll, withoutOne));
    }
    const owner = new Map();
    for (const [truck, stops] of Object.entries(plan)) for (const stop of stops) owner.set(stop.order, truck);
    const unassigned = s.orders.filter(o => !owner.has(o.id)).map(o => {
      const idx = s.orderIndex.get(o.id);
      return { order: o.id, eligibleTrucks: this.allowed[idx].map(k => s.trucks[k].id),
        conflictsWithCurrentPlan: this.allowed[idx].flatMap(k => this.windowed.filter(a =>
          owner.get(s.orders[a].id) === s.trucks[k].id && this.conflict(a, idx, k)).map(a => ({ order: s.orders[a].id, truck: s.trucks[k].id }))) };
    });
    return { maxFulfilledUpperBound: count.upperBound, maxValueUpperBound: value.upperBound, scoreUpperBound,
      allOrdersPossible: count.upperBound < s.nO ? false : null,
      perfectScorePossible: scoreUpperBound < 1000 - 1e-9 ? false : null,
      boundSearchComplete: count.complete && value.complete,
      minimumEmptyKmForFullFulfillment, minimumEmptyKmAtMaximumValue, requiredForMaximumValue, requiredActiveTrucks, forcedEmpty, unassigned,
      method: 'Optimistic shortest-path travel and aggregate pauses; single-order clock relaxation with free transit and voluntary pauses; pairwise assignment relaxation. Null means not disproved, not guaranteed.' };
  }
}
