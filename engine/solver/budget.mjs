/**
 * Budget polish: squeeze the last points out of a plan that already fulfils the maximum.
 *
 * Once every reachable order is delivered, cost and CO2 efficiency sit at 100% and the
 * unavoidable empty kilometres are fixed, only the loaded ratio can still move:
 *
 *     loaded_ratio = 1 - empty_km / total_km
 *
 * More total (loaded) kilometres dilute the empty ones, until total cost or CO2 reaches its
 * reference value: beyond that the capped efficiency terms drop much faster than the ratio rises.
 * So the extra kilometres should be driven by the cheapest, cleanest trucks, and every km on an
 * expensive truck (hazmat at 2.16 EUR/km against 1.20) wastes budget that could buy almost two
 * cheap loaded km instead.
 *
 * A plain search on the score cannot see that: shortening a hazmat route lowers total km,
 * so the score drops until somebody else spends the freed budget. This module therefore runs two
 * phases of simulated annealing over the same move set:
 *
 *   A. "virtual padding": unused cost/CO2 budget is credited as loaded km on the best mix of
 *      cheap trucks (a two-constraint LP), so cutting expensive km is rewarded immediately;
 *   B. the true score, with only the cheap "padding" trucks allowed to change: their stops are
 *      reordered into longer, always-loaded zig-zags until the budget is used up.
 *
 * Hard rules kept by every move: the same orders stay assigned, nobody is late, capacity,
 * truck type, pickup before delivery, and no idle daily-rest event the server has not confirmed.
 */
import { rng32 } from '../core/rng.mjs?v=0b59465374724ba7';
import { Evaluator, Route } from './route.mjs?v=0b59465374724ba7';
import { DEFAULT_RULES } from '../core/rules.mjs?v=0b59465374724ba7';

const EPS = 1e-12;

export class BudgetPolish {
  /**
   * @param {object} scn scenario
   * @param {Record<string, {action:string, order:string}[]>} plan a valid plan to start from
   */
  constructor(scn, plan, { seed = 1, rules = DEFAULT_RULES, costMargin = 0, co2Margin = 0 } = {}) {
    this.costMargin = costMargin; this.co2Margin = co2Margin;
    this.scn = scn;
    this.rand = rng32(seed * 2246822519 + 3);
    this.ev = new Evaluator(scn, { rules });
    const cap = this.ev.maxStops;
    this.routes = Array.from({ length: scn.nT }, (_, k) => new Route(k, cap));
    this.tmp = [new Route(0, cap), new Route(0, cap)];
    this.buf = [new Int32Array(cap), new Int32Array(cap)];
    this.where = new Int16Array(scn.nO).fill(-1);
    this.mark = new Int32Array(scn.nO); this.markId = 0;
    this.pF = (1000 * rules.wFulfillment) / scn.valueTotal;
    this.pC = 1000 * rules.wCost; this.pL = 1000 * rules.wLoaded; this.pE = 1000 * rules.wCo2;
    this.refPerOrder = scn.refKmAll / scn.nO;
    this.load(plan);
    this.padTrucks = [];
    this.virtual = false;
    this.mutable = new Uint8Array(scn.nT).fill(1);
  }

  load(plan) {
    const scn = this.scn;
    for (const r of this.routes) r.n = 0;
    this.where.fill(-1);
    for (const [truckId, stops] of Object.entries(plan ?? {})) {
      const k = scn.truckIndex.get(truckId), r = this.routes[k];
      for (const s of stops) {
        const o = scn.orderIndex.get(s.order);
        r.stops[r.n++] = (o << 1) | (s.action === 'delivery' ? 1 : 0);
        this.where[o] = k;
      }
    }
    for (const r of this.routes) this.ev.simulate(r);
    this.totals();
  }

  totals() {
    const scn = this.scn;
    this.F = 0; this.N = 0; this.C = 0; this.E = 0; this.L = 0; this.T = 0;
    for (const r of this.routes) {
      this.F += r.value; this.N += r.count; this.T += r.km; this.L += r.loadedKm;
      this.C += r.km * scn.tCost[r.k]; this.E += r.km * scn.tCo2[r.k];
    }
  }

  toPlan() {
    const scn = this.scn, plan = {};
    for (const r of this.routes) {
      if (!r.n) continue;
      plan[scn.trucks[r.k].id] = Array.from(r.stops.subarray(0, r.n), s =>
        ({ action: s & 1 ? 'delivery' : 'pickup', order: scn.orders[s >> 1].id }));
    }
    return plan;
  }

  /** Most loaded km that the unused budget (sc, se) buys on the padding trucks. */
  pad(sc, se) {
    const P = this.padTrucks;
    let best = 0;
    for (let a = 0; a < P.length; a++) {
      const [c1, e1] = P[a];
      const x = Math.min(sc / c1, se / e1);
      if (x > best) best = x;
      for (let b = a + 1; b < P.length; b++) {
        const [c2, e2] = P[b];
        const det = c1 * e2 - c2 * e1;
        if (Math.abs(det) < EPS) continue;
        const u = (sc * e2 - c2 * se) / det, v = (c1 * se - sc * e1) / det;
        if (u >= 0 && v >= 0 && u + v > best) best = u + v;
      }
    }
    return best;
  }

  /** Real challenge score of the given totals (no violations by construction). */
  score(F, N, C, E, L, T) {
    const refKm = this.refPerOrder * N, rc = refKm * this.scn.minCost, re = refKm * this.scn.minCo2;
    if (T <= 0) return this.pF * F;
    return this.pF * F + (C <= rc ? this.pC : (this.pC * rc) / C) + (this.pL * L) / T + (E <= re ? this.pE : (this.pE * re) / E);
  }

  /**
   * Search objective: the score, plus the budget credited as cheap loaded km in phase A.
   * Both budgets are shrunk by `costMargin` / `co2Margin` so that a plan sitting on the cap
   * survives any rounding of reference_km on the server; the exported score is never affected.
   */
  objective(F, N, C, E, L, T) {
    const refKm = this.refPerOrder * N;
    const rc = refKm * this.scn.minCost - this.costMargin, re = refKm * this.scn.minCo2 - this.co2Margin;
    if (this.virtual && C <= rc && E <= re) { const x = this.pad(rc - C, re - E); L += x; T += x; }
    if (T <= 0) return this.pF * F;
    return this.pF * F + (C <= rc ? this.pC : (this.pC * rc) / C) + (this.pL * L) / T + (E <= re ? this.pE : (this.pE * re) / E);
  }

  get value() { return this.objective(this.F, this.N, this.C, this.E, this.L, this.T); }
  get trueScore() { return this.score(this.F, this.N, this.C, this.E, this.L, this.T); }

  /**
   * Write `n` stops into scratch route `slot` for truck k, check the hard rules and simulate.
   * Returns the simulated route, or null when the stop list breaks a rule.
   */
  build(slot, k, stops, n) {
    const scn = this.scn, out = this.tmp[slot], cap = scn.tCap[k];
    const id = ++this.markId, mark = this.mark;
    let load = 0;
    for (let q = 0; q < n; q++) {
      const s = stops[q], o = s >> 1;
      if (s & 1) {
        if (mark[o] !== id) return null;         // delivery before pickup
        mark[o] = -id; load -= scn.oW[o];
      } else {
        if (!scn.compat[k * scn.nO + o]) return null;
        mark[o] = id; load += scn.oW[o];
        if (load > cap) return null;
      }
    }
    out.k = k; out.n = n;
    out.stops.set(stops.subarray(0, n));
    this.ev.simulate(out);
    if (out.lateMin || out.tooLate || out.ambig) return null;
    return out;
  }

  /** Accept/reject one or two rebuilt routes. */
  consider(cands, temp) {
    const scn = this.scn;
    let F = this.F, N = this.N, C = this.C, E = this.E, L = this.L, T = this.T;
    for (const nr of cands) {
      const r = this.routes[nr.k], dKm = nr.km - r.km;
      F += nr.value - r.value; N += nr.count - r.count;
      T += dKm; L += nr.loadedKm - r.loadedKm;
      C += dKm * scn.tCost[nr.k]; E += dKm * scn.tCo2[nr.k];
    }
    if (N < this.N - 0.5 || F < this.F - 1e-9) return false;
    const delta = this.objective(F, N, C, E, L, T) - this.value;
    if (delta < -1e-12 && !(temp > 0 && this.rand() < Math.exp(delta / temp))) return false;
    for (const nr of cands) {
      const r = this.routes[nr.k];
      for (let q = 0; q < r.n; q++) if (this.where[r.stops[q] >> 1] === nr.k) this.where[r.stops[q] >> 1] = -1;
      r.copyFrom(nr);
      for (let q = 0; q < r.n; q++) this.where[r.stops[q] >> 1] = nr.k;
    }
    this.F = F; this.N = N; this.C = C; this.E = E; this.L = L; this.T = T;
    return true;
  }

  // ---- moves -------------------------------------------------------------------------------

  pickRoute(minStops = 2) {
    const R = this.routes;
    for (let tries = 0; tries < 50; tries++) {
      const r = R[Math.floor(this.rand() * R.length)];
      if (r.n >= minStops && this.mutable[r.k]) return r;
    }
    return null;
  }

  /** Move one stop to another position of the same route. */
  shiftStop(temp) {
    const r = this.pickRoute(3); if (!r) return false;
    const n = r.n, src = r.stops, dst = this.buf[0];
    const q = Math.floor(this.rand() * n), s = src[q], o = s >> 1;
    let partner = -1;
    for (let p = 0; p < n; p++) if (p !== q && src[p] >> 1 === o) { partner = p; break; }
    // allowed positions in the list without q
    let lo = 0, hi = n - 1;
    const pp = partner > q ? partner - 1 : partner;
    if (s & 1) lo = pp + 1; else hi = pp;
    let to = lo + Math.floor(this.rand() * (hi - lo + 1));
    if (to === q) return false;
    let w = 0;
    for (let p = 0; p < n; p++) { if (p === q) continue; if (w === to) dst[w++] = s; dst[w++] = src[p]; }
    if (w === to) dst[w++] = s;
    const nr = this.build(0, r.k, dst, n);
    return nr ? this.consider([nr], temp) : false;
  }

  /** Swap two stops of the same route. */
  swapStops(temp) {
    const r = this.pickRoute(3); if (!r) return false;
    const n = r.n, dst = this.buf[0];
    dst.set(r.stops.subarray(0, n));
    const a = Math.floor(this.rand() * n);
    let b = this.rand() < 0.5 ? a + 1 : Math.floor(this.rand() * n);
    if (b >= n || b === a) return false;
    const x = dst[a]; dst[a] = dst[b]; dst[b] = x;
    const nr = this.build(0, r.k, dst, n);
    return nr ? this.consider([nr], temp) : false;
  }

  /** Reverse a segment (2-opt); precedence is checked by build(). */
  reverse(temp) {
    const r = this.pickRoute(3); if (!r) return false;
    const n = r.n, dst = this.buf[0];
    dst.set(r.stops.subarray(0, n));
    let a = Math.floor(this.rand() * n), b = Math.floor(this.rand() * n);
    if (a > b) { const x = a; a = b; b = x; }
    if (b - a < 1) return false;
    for (let i = a, j = b; i < j; i++, j--) { const x = dst[i]; dst[i] = dst[j]; dst[j] = x; }
    const nr = this.build(0, r.k, dst, n);
    return nr ? this.consider([nr], temp) : false;
  }

  /** Move a block of consecutive stops elsewhere in the route (or-opt). */
  moveBlock(temp) {
    const r = this.pickRoute(4); if (!r) return false;
    const n = r.n, src = r.stops, dst = this.buf[0];
    const len = 1 + Math.floor(this.rand() * Math.min(4, n - 1));
    const a = Math.floor(this.rand() * (n - len + 1));
    const rest = n - len;
    const to = Math.floor(this.rand() * (rest + 1));
    if (to === a) return false;
    let w = 0, i = 0;
    for (let p = 0; p < n; p++) {
      if (p >= a && p < a + len) continue;
      if (i === to) for (let z = 0; z < len; z++) dst[w++] = src[a + z];
      dst[w++] = src[p]; i++;
    }
    if (i === to) for (let z = 0; z < len; z++) dst[w++] = src[a + z];
    const nr = this.build(0, r.k, dst, n);
    return nr ? this.consider([nr], temp) : false;
  }

  /** Copy route r without order o into buf[slot]; returns the new length. */
  without(r, o, slot) {
    const dst = this.buf[slot];
    let w = 0;
    for (let q = 0; q < r.n; q++) if (r.stops[q] >> 1 !== o) dst[w++] = r.stops[q];
    return w;
  }

  /** Insert order o into the list buf[slot] of length n at (i, j); i <= j in the list without o. */
  static splice(dst, n, o, i, j, out) {
    let w = 0;
    for (let q = 0; q <= n; q++) {
      if (q === i) out[w++] = o << 1;
      if (q === j) out[w++] = (o << 1) | 1;
      if (q < n) out[w++] = dst[q];
    }
    return w;
  }

  /**
   * Best of `samples` random insertions of order o into truck k, given the list base (length n)
   * that the truck would have without o. Returns the best simulated route (copied to tmp[slot]).
   */
  bestInsertion(k, base, n, o, slot, samples, partner = null) {
    const scn = this.scn;
    if (!scn.compat[k * scn.nO + o]) return null;
    const out = new Int32Array(n + 2);
    let bestVal = -Infinity, bestStops = null;
    const total = ((n + 1) * (n + 2)) / 2;
    const exhaustive = total <= samples;
    const tryAt = (i, j) => {
      const m = BudgetPolish.splice(base, n, o, i, j, out);
      const nr = this.build(slot, k, out, m);
      if (!nr) return;
      const routes = partner ? [nr, partner] : [nr];
      const v = this.valueWith(routes);
      if (v > bestVal) { bestVal = v; bestStops = out.slice(0, m); }
    };
    if (exhaustive) { for (let i = 0; i <= n; i++) for (let j = i; j <= n; j++) tryAt(i, j); }
    else for (let s = 0; s < samples; s++) {
      const i = Math.floor(this.rand() * (n + 1));
      const j = i + Math.floor(this.rand() * (n - i + 1));
      tryAt(i, j);
    }
    if (!bestStops) return null;
    return this.build(slot, k, bestStops, bestStops.length);
  }

  /** Objective value if the given simulated routes replaced their trucks' current routes. */
  valueWith(cands) {
    const scn = this.scn;
    let F = this.F, N = this.N, C = this.C, E = this.E, L = this.L, T = this.T;
    for (const nr of cands) {
      const r = this.routes[nr.k], dKm = nr.km - r.km;
      F += nr.value - r.value; N += nr.count - r.count;
      T += dKm; L += nr.loadedKm - r.loadedKm;
      C += dKm * scn.tCost[nr.k]; E += dKm * scn.tCo2[nr.k];
    }
    if (N < this.N - 0.5 || F < this.F - 1e-9) return -Infinity;
    return this.objective(F, N, C, E, L, T);
  }

  /** Re-insert one order: into the same truck or another compatible one. */
  relocate(temp, samples = 40) {
    const scn = this.scn;
    const o = Math.floor(this.rand() * scn.nO), a = this.where[o];
    if (a < 0 || !this.mutable[a]) return false;
    let b = this.rand() < 0.3 ? a : Math.floor(this.rand() * scn.nT);
    if (!this.mutable[b] || !scn.compat[b * scn.nO + o]) return false;
    const ra = this.routes[a];
    if (b === a) {
      const n = this.without(ra, o, 0);
      const nr = this.bestInsertion(a, this.buf[0].slice(0, n), n, o, 0, samples);
      return nr ? this.consider([nr], temp) : false;
    }
    const rb = this.routes[b];
    // a truck that starts working needs a loaded first leg; leave that to the bigger moves
    if (rb.n === 0 && scn.tStart[b] !== scn.oP[o]) return false;
    const na = this.without(ra, o, 0);
    const ka = this.build(1, a, this.buf[0], na);
    if (!ka) return false;
    const keepA = new Route(a, this.ev.maxStops); keepA.copyFrom(ka);
    const nb = rb.n;
    const nr = this.bestInsertion(b, rb.stops.slice(0, nb), nb, o, 0, samples, keepA);
    return nr ? this.consider([nr, keepA], temp) : false;
  }

  /** Exchange two orders between trucks, each taking the other's stop positions. */
  exchange(temp) {
    const scn = this.scn;
    const o1 = Math.floor(this.rand() * scn.nO), o2 = Math.floor(this.rand() * scn.nO);
    const a = this.where[o1], b = this.where[o2];
    if (a < 0 || b < 0 || a === b || !this.mutable[a] || !this.mutable[b]) return false;
    if (!scn.compat[a * scn.nO + o2] || !scn.compat[b * scn.nO + o1]) return false;
    const ra = this.routes[a], rb = this.routes[b];
    const A = this.buf[0], B = this.buf[1];
    for (let q = 0; q < ra.n; q++) { const s = ra.stops[q]; A[q] = s >> 1 === o1 ? (o2 << 1) | (s & 1) : s; }
    for (let q = 0; q < rb.n; q++) { const s = rb.stops[q]; B[q] = s >> 1 === o2 ? (o1 << 1) | (s & 1) : s; }
    const na = this.build(0, a, A, ra.n); if (!na) return false;
    const nb = this.build(1, b, B, rb.n); if (!nb) return false;
    return this.consider([na, nb], temp);
  }

  // ---- ruin and recreate -------------------------------------------------------------------

  /** Rebuild route k from its own stops minus the orders flagged in `gone`; no rule checks. */
  strip(k, gone) {
    const r = this.routes[k], scn = this.scn;
    let w = 0;
    for (let q = 0; q < r.n; q++) if (!gone[r.stops[q] >> 1]) r.stops[w++] = r.stops[q];
    if (w === r.n) return;
    this.F -= r.value; this.N -= r.count; this.T -= r.km; this.L -= r.loadedKm;
    this.C -= r.km * scn.tCost[k]; this.E -= r.km * scn.tCo2[k];
    r.n = w; this.ev.simulate(r);
    this.F += r.value; this.N += r.count; this.T += r.km; this.L += r.loadedKm;
    this.C += r.km * scn.tCost[k]; this.E += r.km * scn.tCo2[k];
  }

  /**
   * Best on-time position for order o over all mutable trucks. Candidates are ranked by the
   * objective computed from distances alone (exact when nobody becomes late), then replayed in
   * that order until one keeps every window; at most `maxSim` replays.
   */
  bestPlace(o, noise = 0, maxSim = 120) {
    const scn = this.scn, nC = scn.nC, dist = scn.dist;
    const P = scn.oP[o], D = scn.oD[o], w = scn.oW[o], dPD = dist[P * nC + D];
    const F1 = this.F + scn.oVal[o], N1 = this.N + 1;
    const cand = this.cand ??= { v: new Float64Array(1 << 16), k: new Int32Array(1 << 16), i: new Int32Array(1 << 16), j: new Int32Array(1 << 16) };
    let m = 0;
    for (let k = 0; k < scn.nT; k++) {
      if (!this.mutable[k] || !scn.compat[k * scn.nO + o]) continue;
      const r = this.routes[k], n = r.n, cap = scn.tCap[k], ck = scn.tCost[k], ek = scn.tCo2[k];
      const city = r.city, leg = r.leg, cnt = r.cnt, load = r.load, emptyPre = r.emptyPre;
      const start = scn.tStart[k];
      for (let i = 0; i <= n; i++) {
        if (load[i] + w > cap) continue;
        const prev = i === 0 ? start : city[i - 1];
        const dPrevP = dist[prev * nC + P];
        const emptyI = cnt[i] === 0;
        for (let j = i; j <= n; j++) {
          if (j > i && load[j] + w > cap) break;
          let dKm, dEmpty;
          if (j === i) {
            const tail = i < n ? dist[D * nC + city[i]] - leg[i] : 0;
            dKm = dPrevP + dPD + tail;
            dEmpty = emptyI ? dPrevP + tail : 0;
          } else {
            const before = city[j - 1];
            const tail = j < n ? dist[D * nC + city[j]] - leg[j] : 0;
            dKm = dPrevP + dist[P * nC + city[i]] - leg[i] + dist[before * nC + D] + tail;
            dEmpty = (emptyI ? dPrevP - leg[i] : 0) - (emptyPre[j] - emptyPre[i + 1]) + (j < n && cnt[j] === 0 ? tail : 0);
          }
          let v = this.objective(F1, N1, this.C + ck * dKm, this.E + ek * dKm, this.L + dKm - dEmpty, this.T + dKm);
          if (noise) v -= noise * this.rand();
          if (m < cand.v.length) { cand.v[m] = v; cand.k[m] = k; cand.i[m] = i; cand.j[m] = j; m++; }
        }
      }
    }
    if (!m) return null;
    const idx = Array.from({ length: m }, (_, x) => x).sort((a, b) => cand.v[b] - cand.v[a]);
    const out = this.buf[0];
    for (let s = 0; s < Math.min(m, maxSim); s++) {
      const x = idx[s], k = cand.k[x], r = this.routes[k];
      const len = BudgetPolish.splice(r.stops, r.n, o, cand.i[x], cand.j[x], out);
      const nr = this.build(0, k, out, len);
      if (nr) return nr;
    }
    return null;
  }

  /** Install a simulated scratch route (bookkeeping only, no acceptance test). */
  install(nr) {
    const scn = this.scn, r = this.routes[nr.k];
    this.F += nr.value - r.value; this.N += nr.count - r.count; this.T += nr.km - r.km; this.L += nr.loadedKm - r.loadedKm;
    this.C += (nr.km - r.km) * scn.tCost[nr.k]; this.E += (nr.km - r.km) * scn.tCo2[nr.k];
    r.copyFrom(nr);
    for (let q = 0; q < r.n; q++) this.where[r.stops[q] >> 1] = nr.k;
  }

  /** Choose orders to remove: a whole route, a geographic cluster, or a random handful. */
  pickRuin() {
    const scn = this.scn, rand = this.rand, out = [];
    const x = rand();
    if (x < 0.3) {
      const r = this.pickRoute(2);
      if (!r) return out;
      for (let q = 0; q < r.n; q++) if (!(r.stops[q] & 1)) out.push(r.stops[q] >> 1);
      // long routes: take a contiguous slice instead of everything
      if (out.length > 10) { const a = Math.floor(rand() * (out.length - 8)); return out.slice(a, a + 3 + Math.floor(rand() * 6)); }
      return out;
    }
    const q = 2 + Math.floor(rand() * rand() * 9);
    if (x < 0.7) {
      const seed = Math.floor(rand() * scn.nO);
      const score = o => Math.min(scn.dist[scn.oP[seed] * scn.nC + scn.oP[o]], scn.dist[scn.oD[seed] * scn.nC + scn.oD[o]])
        + 0.3 * scn.dist[scn.oP[seed] * scn.nC + scn.oD[o]];
      const all = [];
      for (let o = 0; o < scn.nO; o++) if (this.where[o] >= 0 && this.mutable[this.where[o]]) all.push([score(o) * (0.7 + 0.6 * rand()), o]);
      all.sort((a, b) => a[0] - b[0]);
      return all.slice(0, q).map(e => e[1]);
    }
    for (let t = 0; t < 4 * q && out.length < q; t++) {
      const o = Math.floor(rand() * scn.nO);
      if (this.where[o] >= 0 && this.mutable[this.where[o]] && !out.includes(o)) out.push(o);
    }
    return out;
  }

  ruin(temp) {
    const scn = this.scn;
    const removed = this.pickRuin().filter(o => this.where[o] >= 0 && this.mutable[this.where[o]]);
    if (!removed.length) return false;
    const before = this.value, snap = this.snapshot();
    const gone = new Uint8Array(scn.nO), touched = new Set();
    for (const o of removed) { gone[o] = 1; touched.add(this.where[o]); }
    for (const k of touched) this.strip(k, gone);
    for (const o of removed) this.where[o] = -1;
    // order of reinsertion: windows first, then random
    removed.sort((a, b) => ((scn.oPF[b] >= 0 || scn.oDF[b] >= 0) - (scn.oPF[a] >= 0 || scn.oDF[a] >= 0)) || this.rand() - 0.5);
    const noise = this.rand() < 0.5 ? 0 : temp * 2;
    for (const o of removed) {
      const nr = this.bestPlace(o, noise);
      if (!nr) { this.restore(snap); return false; }
      this.install(nr);
    }
    // stripped routes may have shifted a break; every route must still be clean
    for (const k of touched) { const r = this.routes[k]; if (r.lateMin || r.tooLate || r.ambig) { this.restore(snap); return false; } }
    const delta = this.value - before;
    if (delta >= -1e-12 || (temp > 0 && this.rand() < Math.exp(delta / temp))) return true;
    this.restore(snap);
    return false;
  }

  /**
   * Simulated annealing. `tempKm` is the temperature in "km of loaded driving", converted to
   * points with the current marginal value of one km, so the same schedule fits every scenario.
   */
  anneal({ iterations = 200000, tempKmStart = 150, tempKmEnd = 0.05, deadline = Infinity, mix } = {}) {
    const moves = mix ?? [
      [0.26, t => this.shiftStop(t)], [0.12, t => this.swapStops(t)], [0.08, t => this.reverse(t)],
      [0.16, t => this.moveBlock(t)], [0.20, t => this.relocate(t)], [0.08, t => this.exchange(t)],
      [0.10, t => this.ruin(t)],
    ];
    let bestVal = this.value, bestPlan = this.snapshot(), accepted = 0;
    for (let it = 0; it < iterations; it++) {
      if ((it & 255) === 0 && performance.now() >= deadline) break;
      const frac = it / iterations;
      const tempKm = tempKmStart * (tempKmEnd / tempKmStart) ** frac;
      const perKm = Math.max(1e-9, (this.pL * Math.max(1, this.T - this.L)) / (this.T * this.T));
      const temp = tempKm * perKm;
      let x = this.rand(), m = moves.length - 1;
      for (let i = 0; i < moves.length; i++) { x -= moves[i][0]; if (x <= 0) { m = i; break; } }
      if (moves[m][1](temp)) accepted++;
      if (this.value > bestVal + 1e-12) { bestVal = this.value; bestPlan = this.snapshot(); }
    }
    this.restore(bestPlan);
    return { bestVal, accepted };
  }

  snapshot() { return this.routes.map(r => r.stops.slice(0, r.n)); }

  restore(snap) {
    for (const r of this.routes) {
      const s = snap[r.k];
      r.n = s.length; r.stops.set(s);
      this.ev.simulate(r);
    }
    this.where.fill(-1);
    for (const r of this.routes) for (let q = 0; q < r.n; q++) this.where[r.stops[q] >> 1] = r.k;
    this.totals();
  }
}

/**
 * Trucks that can stretch their loaded driving without new empty km: they already carry at
 * least two orders. Returns [cost/km, co2/km, k] for each.
 */
export function paddingCandidates(bp) {
  const scn = bp.scn, out = [];
  for (const r of bp.routes) if (r.n >= 4) out.push([scn.tCost[r.k], scn.tCo2[r.k], r.k]);
  return out;
}
