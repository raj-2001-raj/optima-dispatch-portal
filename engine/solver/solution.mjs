/**
 * Solution = one Route per truck + the six totals the score is made of.
 *
 * The solver never optimises a proxy such as "total distance". `Objective.score()` is the
 * organizers' formula, evaluated on the totals in O(1); every move in the search is judged by
 * the change it causes in that number.
 */
import { DEFAULT_RULES } from '../core/rules.mjs?v=293d5e31c4ab94c6';
import { Route } from './route.mjs?v=293d5e31c4ab94c6';

export class Objective {
  /**
   * @param {object} scn
   * @param {{wCost?:number, wCo2?:number, wAmbig?:number, rules?:object}} [opts]
   *   wCost / wCo2: "points per 100% of reference cost/CO2" used as a tie-breaker. The real
   *   score is flat once cost and CO2 are below their reference (min(1, ...)), so without a
   *   tie-breaker the search would have no reason to prefer the cheaper of two 1000-point
   *   plans. Kept small on purpose: 1% of the whole reference cost is worth 0.2 points,
   *   an undelivered order costs 2-4.
   */
  constructor(scn, { wCost = 20, wCo2 = 15, wAmbig = 5, fulfillmentBonus = 0, rules = DEFAULT_RULES } = {}) {
    this.scn = scn;
    this.pF = (1000 * rules.wFulfillment) / scn.valueTotal;   // points per unit of fulfilled value
    this.pC = 1000 * rules.wCost;                             // 200
    this.pL = 1000 * rules.wLoaded;                           // 150
    this.pE = 1000 * rules.wCo2;                              // 150
    this.refPerOrder = scn.refKmAll / scn.nO;                 // reference km earned per fulfilled order
    this.minCost = scn.minCost; this.minCo2 = scn.minCo2;
    this.sC = wCost / (scn.refKmAll * scn.minCost);
    this.sE = wCo2 / (scn.refKmAll * scn.minCo2);
    this.wA = wAmbig;
    this.fulfillmentBonus = fulfillmentBonus;
  }

  /** The official score (section 9 of the challenge), for a plan without rule violations. */
  score(F, N, C, E, L, T) {
    if (T <= 0) return this.pF * F;
    const refKm = this.refPerOrder * N;
    const rc = refKm * this.minCost, re = refKm * this.minCo2;
    return this.pF * F + (C <= rc ? this.pC : (this.pC * rc) / C) + (this.pL * L) / T + (E <= re ? this.pE : (this.pE * re) / E);
  }

  /** What the search maximises: the official score, a mild cost/CO2 tie-breaker, and a
   *  penalty on events whose server behaviour could not be observed during calibration. */
  value(F, N, C, E, L, T, A) {
    return this.score(F, N, C, E, L, T) + this.fulfillmentBonus * N - this.sC * C - this.sE * E - this.wA * A;
  }
}

export class Solution {
  constructor(scn, ev, obj) {
    this.scn = scn; this.ev = ev; this.obj = obj;
    this.routes = Array.from({ length: scn.nT }, (_, k) => new Route(k, ev.maxStops));
    this.where = new Int16Array(scn.nO).fill(-1);   // truck index of each order, -1 = unassigned
    this.F = 0; this.N = 0; this.C = 0; this.E = 0; this.L = 0; this.T = 0; this.A = 0;
    this.assigned = 0;
  }

  get value() { return this.obj.value(this.F, this.N, this.C, this.E, this.L, this.T, this.A); }
  get score() { return this.obj.score(this.F, this.N, this.C, this.E, this.L, this.T); }

  #sub(r) {
    const k = r.k;
    this.F -= r.value; this.N -= r.count; this.A -= r.ambig;
    this.T -= r.km; this.L -= r.loadedKm;
    this.C -= r.km * this.scn.tCost[k]; this.E -= r.km * this.scn.tCo2[k];
  }
  #add(r) {
    const k = r.k;
    this.F += r.value; this.N += r.count; this.A += r.ambig;
    this.T += r.km; this.L += r.loadedKm;
    this.C += r.km * this.scn.tCost[k]; this.E += r.km * this.scn.tCo2[k];
  }

  /** Recompute all totals from the routes (kills floating-point drift, used after bulk edits). */
  refreshTotals() {
    this.F = 0; this.N = 0; this.C = 0; this.E = 0; this.L = 0; this.T = 0; this.A = 0;
    let assigned = 0;
    for (const r of this.routes) { this.#add(r); assigned += r.n >> 1; }
    this.assigned = assigned;
  }

  copyFrom(src) {
    for (let k = 0; k < this.routes.length; k++) this.routes[k].copyFrom(src.routes[k]);
    this.where.set(src.where);
    this.F = src.F; this.N = src.N; this.C = src.C; this.E = src.E; this.L = src.L; this.T = src.T; this.A = src.A;
    this.assigned = src.assigned;
  }

  clone() { const s = new Solution(this.scn, this.ev, this.obj); s.copyFrom(this); return s; }

  /** Insert order o into truck k: pickup before position i, delivery before position j (i <= j). */
  insert(o, k, i, j) {
    const r = this.routes[k], st = r.stops, n = r.n;
    this.#sub(r);
    for (let q = n - 1; q >= j; q--) st[q + 2] = st[q];
    st[j + 1] = (o << 1) | 1;
    for (let q = j - 1; q >= i; q--) st[q + 1] = st[q];
    st[i] = o << 1;
    r.n = n + 2;
    this.ev.simulate(r);
    this.#add(r);
    this.where[o] = k; this.assigned++;
  }

  remove(o) {
    const k = this.where[o];
    if (k < 0) return;
    const r = this.routes[k], st = r.stops;
    this.#sub(r);
    let w = 0;
    for (let q = 0; q < r.n; q++) if (st[q] >> 1 !== o) st[w++] = st[q];
    r.n = w;
    this.ev.simulate(r);
    this.#add(r);
    this.where[o] = -1; this.assigned--;
  }

  /** Remove several orders at once; each affected route is re-simulated only once. */
  removeMany(orders) {
    const touched = new Set();
    for (const o of orders) { const k = this.where[o]; if (k >= 0) { touched.add(k); this.where[o] = -1; this.assigned--; } }
    for (const k of touched) {
      const r = this.routes[k], st = r.stops;
      this.#sub(r);
      let w = 0;
      for (let q = 0; q < r.n; q++) if (this.where[st[q] >> 1] === k) st[w++] = st[q];
      r.n = w;
      this.ev.simulate(r);
      this.#add(r);
    }
  }

  /** Replace the stop list of truck k wholesale (used by undo and by truck swaps). */
  setRoute(k, stops, n) {
    const r = this.routes[k];
    this.#sub(r);
    // Only forget orders that still point at this truck: when two trucks exchange their
    // routes, the first call has already re-homed them.
    for (let q = 0; q < r.n; q++) { const o = r.stops[q] >> 1; if (this.where[o] === k) this.where[o] = -1; }
    this.assigned -= r.n >> 1;
    for (let q = 0; q < n; q++) { r.stops[q] = stops[q]; this.where[stops[q] >> 1] = k; }
    r.n = n;
    this.assigned += n >> 1;
    this.ev.simulate(r);
    this.#add(r);
  }

  unassigned() {
    const out = [];
    for (let o = 0; o < this.scn.nO; o++) if (this.where[o] < 0) out.push(o);
    return out;
  }

  // ---- conversion to / from the submission format ----------------------------------------------
  toPlan() {
    const scn = this.scn, plan = {};
    for (const r of this.routes) {
      if (r.n === 0) continue;
      const stops = [];
      for (let q = 0; q < r.n; q++) {
        const s = r.stops[q];
        stops.push({ action: s & 1 ? 'delivery' : 'pickup', order: scn.orders[s >> 1].id });
      }
      plan[scn.trucks[r.k].id] = stops;
    }
    return plan;
  }

  loadPlan(plan) {
    const scn = this.scn;
    for (const r of this.routes) r.n = 0;
    this.where.fill(-1);
    for (const [truckId, stops] of Object.entries(plan ?? {})) {
      const k = scn.truckIndex.get(truckId);
      if (k === undefined) throw new Error(`plan refers to unknown truck ${truckId}`);
      const r = this.routes[k];
      for (const s of stops) {
        const o = scn.orderIndex.get(s.order);
        if (o === undefined) throw new Error(`plan refers to unknown order ${s.order}`);
        r.stops[r.n++] = (o << 1) | (s.action === 'delivery' ? 1 : 0);
        this.where[o] = k;
      }
    }
    for (const r of this.routes) this.ev.simulate(r);
    this.refreshTotals();
    return this;
  }

  /** Cheap structural self-check used by tests and by the solver in debug mode. */
  check() {
    const scn = this.scn;
    const seen = new Int8Array(scn.nO);
    for (const r of this.routes) {
      let load = 0;
      for (let q = 0; q < r.n; q++) {
        const s = r.stops[q], o = s >> 1;
        if (this.where[o] !== r.k) throw new Error(`order ${scn.orders[o].id} is on truck ${r.k} but where=${this.where[o]}`);
        if (!scn.compat[r.k * scn.nO + o]) throw new Error(`order ${scn.orders[o].id} not allowed on ${scn.trucks[r.k].id}`);
        if (s & 1) { if (seen[o] !== 1) throw new Error(`delivery before pickup: ${scn.orders[o].id}`); seen[o] = 2; load -= scn.oW[o]; }
        else { if (seen[o] !== 0) throw new Error(`duplicate pickup: ${scn.orders[o].id}`); seen[o] = 1; load += scn.oW[o]; }
        if (load > scn.tCap[r.k]) throw new Error(`capacity exceeded on ${scn.trucks[r.k].id} at stop ${q}`);
      }
      if (load !== 0) throw new Error(`truck ${scn.trucks[r.k].id} ends with cargo on board`);
    }
    for (let o = 0; o < scn.nO; o++) if ((this.where[o] >= 0) !== (seen[o] === 2)) throw new Error(`bookkeeping broken for ${scn.orders[o].id}`);
    return true;
  }
}
