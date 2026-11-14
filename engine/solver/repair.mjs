/**
 * Repair: put unassigned orders back into the plan.
 *
 * Regret-k insertion. For every waiting order we know its best position on every truck
 * (cached, see below). An order whose best option is much better than its second-best one is
 * "urgent": if we do not take that slot now, somebody else may, and the fallback is poor.
 * Each round inserts the order with the largest regret; with k = 1 this degenerates to plain
 * greedy best insertion.
 *
 * Caching: where an order fits best on a truck depends only on that truck's route, so the
 * route-level deltas (km, loaded km, value) stay valid until that route changes. What the
 * insertion is *worth* depends on the whole solution (the score is a ratio of totals), and is
 * recomputed from the cached deltas in O(1) each round.
 *
 * An order is only inserted when that raises the objective. Otherwise it stays unassigned -
 * the scoring formula makes that the better plan (no penalty, just the lost fulfilment).
 */
import { Insertion } from './insertion.mjs?v=224b5f54105168e9';

const EPS = 1e-9;

export class Repair {
  constructor(scn, ev, obj, inserter) {
    this.scn = scn; this.ev = ev; this.obj = obj; this.inserter = inserter;
    const size = scn.nO * scn.nT;
    this.ok = new Uint8Array(size);
    this.pi = new Int32Array(size); this.pj = new Int32Array(size);
    this.dKm = new Int32Array(size); this.dLoaded = new Int32Array(size);
    this.dValue = new Float64Array(size);
    this.dCount = new Int8Array(size); this.dAmbig = new Int8Array(size);
    this.tmp = new Insertion();
  }

  #evaluate(sol, o, k) {
    const idx = o * this.scn.nT + k, t = this.tmp;
    if (this.inserter.best(sol, o, k, t)) {
      this.ok[idx] = 1; this.pi[idx] = t.i; this.pj[idx] = t.j;
      this.dKm[idx] = t.dKm; this.dLoaded[idx] = t.dLoaded; this.dValue[idx] = t.dValue;
      this.dCount[idx] = t.dCount; this.dAmbig[idx] = t.dAmbig;
    } else this.ok[idx] = 0;
  }

  /**
   * @param {Solution} sol       modified in place
   * @param {number[]} pool      orders to insert (not modified)
   * @param {number} regretK     1 = greedy, 2 or 3 = regret
   * @param {number} noise       0..1, random shrink of the estimated gain (diversification)
   * @param {() => number} rand
   * @returns {number} how many orders were inserted
   */
  run(sol, pool, regretK, noise, rand) {
    const scn = this.scn, obj = this.obj, nT = scn.nT;
    const tCost = scn.tCost, tCo2 = scn.tCo2;
    const waiting = pool.filter((o) => sol.where[o] < 0);
    for (const o of waiting) for (let k = 0; k < nT; k++) this.#evaluate(sol, o, k);

    let inserted = 0;
    while (waiting.length) {
      const cur = sol.value;
      const F = sol.F, N = sol.N, C = sol.C, E = sol.E, L = sol.L, T = sol.T, A = sol.A;
      let pick = -1, pickK = -1, pickKey = -Infinity;
      for (let w = 0; w < waiting.length; w++) {
        const o = waiting[w], row = o * nT;
        let b1 = -Infinity, b2 = -Infinity, b3 = -Infinity, k1 = -1;
        for (let k = 0; k < nT; k++) {
          const idx = row + k;
          if (!this.ok[idx]) continue;
          const km = this.dKm[idx];
          let v = obj.value(F + this.dValue[idx], N + this.dCount[idx], C + tCost[k] * km, E + tCo2[k] * km,
            L + this.dLoaded[idx], T + km, A + this.dAmbig[idx]);
          if (noise > 0 && v > cur) v = cur + (v - cur) * (1 - noise * rand());
          if (v > b1) { b3 = b2; b2 = b1; b1 = v; k1 = k; }
          else if (v > b2) { b3 = b2; b2 = v; }
          else if (v > b3) b3 = v;
        }
        if (k1 < 0 || b1 <= cur + EPS) continue;          // no position that pays off right now
        const gain = b1 - cur;
        let key = gain;
        if (regretK >= 2) {
          // not being inserted at all (value `cur`) is always available as a fallback
          let regret = b1 - (b2 > cur ? b2 : cur);
          if (regretK >= 3) regret += b1 - (b3 > cur ? b3 : cur);
          key = regret + 0.1 * gain;
        }
        if (key > pickKey) { pickKey = key; pick = w; pickK = k1; }
      }
      if (pick < 0) break;

      const o = waiting[pick], idx = o * nT + pickK;
      sol.insert(o, pickK, this.pi[idx], this.pj[idx]);
      inserted++;
      waiting[pick] = waiting[waiting.length - 1]; waiting.pop();
      for (const other of waiting) this.#evaluate(sol, other, pickK);   // only this route changed
    }
    return inserted;
  }
}
