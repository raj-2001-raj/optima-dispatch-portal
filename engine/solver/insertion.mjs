/**
 * Best insertion of one order into one route.
 *
 * For a route with n stops there are (n+1)(n+2)/2 ways to place a pickup and a later
 * delivery. For each of them the change in total km and in *loaded* km follows in O(1) from
 * the route cache (prefix sums of empty km, "is the truck empty on leg q"), and so does the
 * exact score after the insertion - provided nobody becomes late.
 *
 * Time is the expensive part, so it is handled in three tiers:
 *   1. positions behind the last time window of a route need no time check at all;
 *   2. cheap lower bounds discard positions that are certainly too late;
 *   3. the survivors are visited best-first and replayed with the real clock. Because the
 *      O(1) value is an upper bound of the true value, the first survivor that keeps every
 *      window is provably the best one, and the search stops there.
 */
const FILTER_SLACK = 90;       // tolerance of the slack pre-filter (minutes), see below
const MAX_REPLAYS = 48;        // clock replays per (order, route)
const MAX_EXACT = 6;           // full exact evaluations per (order, route) when lateness is involved

export class Insertion {
  constructor() { this.clear(); }
  clear() {
    this.ok = false; this.i = -1; this.j = -1;
    this.dKm = 0; this.dLoaded = 0; this.dValue = 0; this.dCount = 0; this.dAmbig = 0;
    this.val = -Infinity;
  }
}

export class Inserter {
  constructor(scn, ev, obj) {
    this.scn = scn; this.ev = ev; this.obj = obj;
    this.#grow(4096);
    this.stats = { calls: 0, candidates: 0, replays: 0, exact: 0 };
  }

  #grow(size) {
    this.cap = size;
    this.cVal = new Float64Array(size);
    this.cI = new Int32Array(size); this.cJ = new Int32Array(size);
    this.cKm = new Int32Array(size); this.cEmpty = new Int32Array(size);
  }

  /**
   * Find the best place for order `o` on truck `k` in solution `sol`.
   * Fills `res` and returns true when at least one feasible position exists.
   * `res.val` is the search objective of the whole solution after the insertion.
   */
  best(sol, o, k, res) {
    const scn = this.scn, ev = this.ev, obj = this.obj;
    res.clear();
    if (!scn.compat[k * scn.nO + o]) return false;
    if (this.feasibility && !this.feasibility.allowed[o].includes(k)) return false;
    this.stats.calls++;

    const r = sol.routes[k], n = r.n;
    const need = ((n + 1) * (n + 2)) >> 1;
    if (need > this.cap) this.#grow(need * 2);
    const cVal = this.cVal, cI = this.cI, cJ = this.cJ, cKm = this.cKm, cEmpty = this.cEmpty;

    const nC = scn.nC, dist = scn.dist, drv = scn.drive;
    const P = scn.oP[o], D = scn.oD[o], w = scn.oW[o], cap = scn.tCap[k], start = scn.tStart[k];
    const dPD = dist[P * nC + D], tPD = drv[P * nC + D];
    const R = ev.R, SERVICE = R.serviceMin, margin = ev.margin;
    const PF = scn.oPF[o], DF = scn.oDF[o];
    const hasPW = PF >= 0, hasDW = DF >= 0;
    const limitP = scn.oPT[o] - margin + R.maxLateMin, limitD = scn.oDT[o] - margin + R.maxLateMin;
    const clean = r.lateMin === 0 && r.tooLate === 0;
    const lastTW = r.lastTW;
    const city = r.city, leg = r.leg, cnt = r.cnt, load = r.load, emptyPre = r.emptyPre, sT = r.sT, slack = r.slack;

    // objective after adding one on-time order, as a function of (dKm, dEmpty)
    const ck = scn.tCost[k], ek = scn.tCo2[k];
    const C0 = sol.C, E0 = sol.E, L0 = sol.L, T0 = sol.T;
    const base = obj.pF * (sol.F + scn.oVal[o]) + obj.fulfillmentBonus * (sol.N + 1) - obj.wA * sol.A;
    const refKm = obj.refPerOrder * (sol.N + 1);
    const rc = refKm * obj.minCost, re = refKm * obj.minCo2;
    const pC = obj.pC, pL = obj.pL, pE = obj.pE, sC = obj.sC, sE = obj.sE;

    let bestVal = -Infinity, bi = -1, bj = -1, bKm = 0, bEmpty = 0;
    let nCand = 0;

    for (let i = 0; i <= n; i++) {
      if (load[i] + w > cap) continue;
      const prev = i === 0 ? start : city[i - 1];
      const dPrevP = dist[prev * nC + P];
      const tI = sT[i];
      let earliestAtP = tI + drv[prev * nC + P];
      if (hasPW) {
        if (tI > limitP) break;                      // the clock only moves forward along the route
        if (earliestAtP > limitP) continue;
        if (earliestAtP < PF) earliestAtP = PF;
      }
      const emptyHere = cnt[i] === 0;
      const touchesOld = i <= lastTW;                // an existing window lies at or after i
      const timed = hasPW || hasDW || touchesOld;

      // ---- delivery directly after the pickup (j == i) ----
      {
        let dKm, dEmpty, ok = true;
        if (i < n) {
          const next = city[i], dDN = dist[D * nC + next];
          dKm = dPrevP + dPD + dDN - leg[i];
          dEmpty = emptyHere ? dPrevP + dDN - leg[i] : 0;
          if (clean && touchesOld) {
            const delay = drv[prev * nC + P] + tPD + drv[D * nC + next] - drv[prev * nC + next] + 2 * SERVICE;
            if (delay > slack[i] + FILTER_SLACK) ok = false;
          }
        } else {
          dKm = dPrevP + dPD;
          dEmpty = emptyHere ? dPrevP : 0;
        }
        if (ok && hasDW && earliestAtP + SERVICE + tPD > limitD) ok = false;
        if (ok) {
          const T1 = T0 + dKm, C1 = C0 + ck * dKm, E1 = E0 + ek * dKm;
          const val = T1 > 0
            ? base + (C1 <= rc ? pC : (pC * rc) / C1) + (pL * (L0 + dKm - dEmpty)) / T1 + (E1 <= re ? pE : (pE * re) / E1) - sC * C1 - sE * E1
            : base;
          if (val > bestVal) {
            if (!timed) { bestVal = val; bi = i; bj = i; bKm = dKm; bEmpty = dEmpty; }
            else { cVal[nCand] = val; cI[nCand] = i; cJ[nCand] = i; cKm[nCand] = dKm; cEmpty[nCand] = dEmpty; nCand++; }
          }
        }
      }

      // ---- delivery later (j > i): the order rides along over the old stops i..j-1 ----
      if (i >= n) continue;
      const ci = city[i];
      const dKmP = dPrevP + dist[P * nC + ci] - leg[i];
      const dEmptyP = emptyHere ? dPrevP - leg[i] : 0;
      if (clean && touchesOld) {
        const delay = drv[prev * nC + P] + drv[P * nC + ci] - drv[prev * nC + ci] + SERVICE;
        if (delay > slack[i] + FILTER_SLACK) continue;
      }
      const emptyUpToI = emptyPre[i + 1];
      for (let j = i + 1; j <= n; j++) {
        if (load[j] + w > cap) break;                // the order would still be on board here
        const before = city[j - 1];
        const dBD = dist[before * nC + D];
        if (hasDW) {
          if (sT[j] > limitD) break;
          if (sT[j] + drv[before * nC + D] > limitD) continue;
        }
        let dKmD, dEmptyD;
        if (j < n) {
          const cj = city[j], dDC = dist[D * nC + cj];
          dKmD = dBD + dDC - leg[j];
          dEmptyD = cnt[j] === 0 ? dDC - leg[j] : 0;
          if (clean && j <= lastTW) {
            const delay = drv[before * nC + D] + drv[D * nC + cj] - drv[before * nC + cj] + SERVICE;
            if (delay > slack[j] + FILTER_SLACK) continue;
          }
        } else { dKmD = dBD; dEmptyD = 0; }
        const dKm = dKmP + dKmD;
        // every old leg strictly between the two new stops is now driven with cargo
        const dEmpty = dEmptyP + dEmptyD - (emptyPre[j] - emptyUpToI);
        const T1 = T0 + dKm, C1 = C0 + ck * dKm, E1 = E0 + ek * dKm;
        const val = T1 > 0
          ? base + (C1 <= rc ? pC : (pC * rc) / C1) + (pL * (L0 + dKm - dEmpty)) / T1 + (E1 <= re ? pE : (pE * re) / E1) - sC * C1 - sE * E1
          : base;
        if (val > bestVal) {
          if (!timed) { bestVal = val; bi = i; bj = j; bKm = dKm; bEmpty = dEmpty; }
          else { cVal[nCand] = val; cI[nCand] = i; cJ[nCand] = j; cKm[nCand] = dKm; cEmpty[nCand] = dEmpty; nCand++; }
        }
      }
    }
    this.stats.candidates += nCand;

    if (bi >= 0) {
      res.ok = true; res.i = bi; res.j = bj; res.val = bestVal;
      res.dKm = bKm; res.dLoaded = bKm - bEmpty; res.dValue = scn.oVal[o]; res.dCount = 1; res.dAmbig = 0;
    }

    // ---- timed candidates, best first ---------------------------------------------------------
    let replays = 0, exact = 0;
    for (;;) {
      let b = -1, bv = bestVal;
      for (let c = 0; c < nCand; c++) if (cVal[c] > bv) { bv = cVal[c]; b = c; }
      if (b < 0) break;
      cVal[b] = -Infinity;
      const i = cI[b], j = cJ[b];
      if (clean) {
        if (replays++ >= MAX_REPLAYS) break;
        if (ev.insertionKeepsTime(r, o, i, j)) {
          // upper bound attained: nothing left in the buffer can be better
          bestVal = bv;
          res.ok = true; res.i = i; res.j = j; res.val = bv;
          res.dKm = cKm[b]; res.dLoaded = cKm[b] - cEmpty[b]; res.dValue = scn.oVal[o]; res.dCount = 1; res.dAmbig = 0;
          break;
        }
      }
      // somebody would be late (or already is): price it exactly, but not too often
      if (exact++ >= MAX_EXACT) { if (clean) continue; else break; }
      const nr = ev.simulateWithInsertion(r, o, i, j);
      // Hard rule: an insertion may cost some punctuality (a few minutes late = a little less
      // value) but must never push anybody past the 60-minute cliff. Cargo that arrives too
      // late still counts as "loaded km" on the server, so the raw score can reward hauling
      // undeliverable orders in a poor plan - we do not build plans on that.
      if (nr.tooLate > r.tooLate) continue;
      const dKm = nr.km - r.km, dLoaded = nr.loadedKm - r.loadedKm;
      const dValue = nr.value - r.value, dCount = nr.count - r.count, dAmbig = nr.ambig - r.ambig;
      const val = obj.value(sol.F + dValue, sol.N + dCount, C0 + ck * dKm, E0 + ek * dKm, L0 + dLoaded, T0 + dKm, sol.A + dAmbig);
      if (val > bestVal) {
        bestVal = val;
        res.ok = true; res.i = i; res.j = j; res.val = val;
        res.dKm = dKm; res.dLoaded = dLoaded; res.dValue = dValue; res.dCount = dCount; res.dAmbig = dAmbig;
      }
    }
    this.stats.replays += replays; this.stats.exact += exact;
    return res.ok;
  }

  /** Objective of `sol` after applying a previously computed insertion on truck k (totals may have moved since). */
  valueAfter(sol, k, ins) {
    const scn = this.scn;
    return this.obj.value(sol.F + ins.dValue, sol.N + ins.dCount, sol.C + scn.tCost[k] * ins.dKm,
      sol.E + scn.tCo2[k] * ins.dKm, sol.L + ins.dLoaded, sol.T + ins.dKm, sol.A + ins.dAmbig);
  }

  /** Exhaustive fallback for missed orders: no heuristic time filters or replay caps. */
  bestExact(sol, o, k, res, deadline = Infinity) {
    res.clear();
    const s = this.scn, r = sol.routes[k];
    if (!s.compat[k * s.nO + o]) return false;
    for (let i = 0; i <= r.n; i++) {
      if (performance.now() >= deadline) break;
      for (let j = i; j <= r.n; j++) {
        if (r.load[j] + s.oW[o] > s.tCap[k]) break;
        const nr = this.ev.simulateWithInsertion(r, o, i, j);
        if (nr.tooLate > r.tooLate) continue;
        const dKm = nr.km - r.km, dLoaded = nr.loadedKm - r.loadedKm;
        const dValue = nr.value - r.value, dCount = nr.count - r.count, dAmbig = nr.ambig - r.ambig;
        const val = this.obj.value(sol.F + dValue, sol.N + dCount, sol.C + s.tCost[k] * dKm,
          sol.E + s.tCo2[k] * dKm, sol.L + dLoaded, sol.T + dKm, sol.A + dAmbig);
        if (val > res.val) Object.assign(res, { ok: true, i, j, val, dKm, dLoaded, dValue, dCount, dAmbig });
      }
    }
    return res.ok;
  }
}
