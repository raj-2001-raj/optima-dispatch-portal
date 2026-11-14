/**
 * Route = the ordered stop list of one truck, plus everything the solver needs to reason
 * about it in O(1): per-position load, "is the truck empty on this leg", clock snapshots,
 * waiting time and time-window slack.
 *
 * `Evaluator.simulate()` is the solver's copy of the time/score state machine in
 * core/simulator.mjs. It is deliberately written as one flat loop over typed arrays (this is
 * the hottest code in the project), and `test/evaluator.test.mjs` checks on thousands of
 * random plans that it returns exactly what the reference simulator returns.
 *
 * Stop encoding: (orderIndex << 1) | isDelivery.
 */
import { DEFAULT_RULES } from '../core/rules.mjs?v=4ed9f685a193fe36';

export const INF = 1 << 29;

export class Route {
  /** @param {number} k truck index  @param {number} cap maximum number of stops */
  constructor(k, cap) {
    this.k = k;
    this.n = 0;
    this.stops = new Int32Array(cap);
    // ---- per position q (0..n). Index n describes the state after the last stop. ----
    this.city = new Int32Array(cap + 1);      // city of stop q
    this.leg = new Int32Array(cap + 1);       // km driven to reach stop q
    this.cnt = new Int32Array(cap + 1);       // orders on board while driving that leg
    this.load = new Int32Array(cap + 1);      // kg on board while driving that leg
    this.emptyPre = new Int32Array(cap + 2);  // empty km on legs 0..q-1
    this.sT = new Int32Array(cap + 1);        // clock just before leg q starts ...
    this.sCont = new Int32Array(cap + 1);     // ... with the driving-since-break counter,
    this.sDaily = new Int32Array(cap + 1);    // ... the driving-since-rest counter
    this.sIdle = new Int32Array(cap + 1);     // ... and the minutes already spent standing still
    this.arr = new Int32Array(cap + 1);       // arrival minute at stop q
    this.wait = new Int32Array(cap + 1);      // minutes waited at stop q for its window
    this.slack = new Int32Array(cap + 2);     // delay stop q can absorb before a window breaks
    // ---- aggregates ----
    this.km = 0; this.loadedKm = 0;
    this.value = 0; this.count = 0;           // fulfilled value (after lateness) and order count
    this.lateMin = 0; this.lateOrders = 0; this.tooLate = 0;
    this.lastTW = -1;                         // last position that has a time window
    this.ambig = 0;                           // events whose server behaviour was not observable
    this.finish = 0;
  }

  /** Copy stops and cache from another route of the same truck. */
  copyFrom(src) {
    const n = src.n, m = n + 1;
    this.n = n;
    this.stops.set(src.stops.subarray(0, n));
    this.city.set(src.city.subarray(0, m));
    this.leg.set(src.leg.subarray(0, m));
    this.cnt.set(src.cnt.subarray(0, m));
    this.load.set(src.load.subarray(0, m));
    this.emptyPre.set(src.emptyPre.subarray(0, m + 1));
    this.sT.set(src.sT.subarray(0, m));
    this.sCont.set(src.sCont.subarray(0, m));
    this.sDaily.set(src.sDaily.subarray(0, m));
    this.sIdle.set(src.sIdle.subarray(0, m));
    this.arr.set(src.arr.subarray(0, m));
    this.wait.set(src.wait.subarray(0, m));
    this.slack.set(src.slack.subarray(0, m + 1));
    this.km = src.km; this.loadedKm = src.loadedKm;
    this.value = src.value; this.count = src.count;
    this.lateMin = src.lateMin; this.lateOrders = src.lateOrders; this.tooLate = src.tooLate;
    this.lastTW = src.lastTW; this.ambig = src.ambig; this.finish = src.finish;
  }
}

export class Evaluator {
  /**
   * @param {object} scn scenario from buildScenario()
   * @param {{margin?:number, rules?:object}} [opts] `margin` = safety minutes subtracted from
   *        the end of every time window while optimising (0 = exactly the server's view).
   */
  constructor(scn, { margin = 0, rules = DEFAULT_RULES } = {}) {
    this.scn = scn;
    this.margin = margin;
    this.R = rules;
    this.lateP = new Int32Array(scn.nO);       // scratch: pickup lateness of orders on the route
    this.stamp = new Int32Array(scn.nO);       // scratch for partial simulations
    this.stampId = 0;
    this.maxStops = 2 * scn.nO + 2;
    this.scratch = new Route(0, this.maxStops);
  }

  /**
   * Recompute the whole cache of `r` from its stop list. Assumes the list is structurally
   * sound (every pickup before its delivery, both on this route); capacity is NOT checked
   * here - the insertion code only ever proposes capacity-feasible positions.
   */
  simulate(r) {
    const scn = this.scn, R = this.R;
    const nC = scn.nC, dist = scn.dist, drv = scn.drive;
    const oP = scn.oP, oD = scn.oD, oW = scn.oW, oVal = scn.oVal;
    const oPF = scn.oPF, oPT = scn.oPT, oDF = scn.oDF, oDT = scn.oDT;
    const lateP = this.lateP, margin = this.margin;
    const BRK_AFTER = R.breakAfterMin, BRK = R.breakMin, REST_AFTER = R.restAfterMin, REST = R.restMin;
    const PAUSE = R.pauseAsBreakMin, SERVICE = R.serviceMin, MAXLATE = R.maxLateMin;
    const lossPerMin = R.lateLossAtMax / R.maxLateMin;
    const stops = r.stops, n = r.n;

    let city = scn.tStart[r.k];
    let t = 0, cont = 0, daily = 0, idle = 0;
    let load = 0, cnt = 0, km = 0, loaded = 0, emptyAcc = 0;
    let value = 0, count = 0, lateMin = 0, lateOrders = 0, tooLate = 0, lastTW = -1, ambig = 0;

    for (let q = 0; q < n; q++) {
      const s = stops[q], o = s >> 1, isDel = s & 1;
      const c = isDel ? oD[o] : oP[o];
      r.city[q] = c; r.cnt[q] = cnt; r.load[q] = load; r.emptyPre[q] = emptyAcc;
      r.sT[q] = t; r.sCont[q] = cont; r.sDaily[q] = daily; r.sIdle[q] = idle;
      let legKm = 0;
      if (c !== city) {
        const idx = city * nC + c;
        legKm = dist[idx];
        km += legKm;
        if (cnt > 0) loaded += legKm; else emptyAcc += legKm;
        // -- standing still before this leg may already have been a break / a rest --
        if (idle >= REST) { daily = 0; cont = 0; ambig++; }   // never observed on the server
        else if (idle >= PAUSE) cont = 0;
        if (daily >= REST_AFTER) { t += REST - idle; daily = 0; cont = 0; }
        else if (cont >= BRK_AFTER) { t += BRK - idle; cont = 0; }
        idle = 0;
        // -- drive, pausing whenever a limit is reached with road still ahead --
        let m = drv[idx];
        for (;;) {
          let step = BRK_AFTER - cont;
          const toRest = REST_AFTER - daily;
          if (toRest < step) step = toRest;
          if (m <= step) { t += m; cont += m; daily += m; break; }
          t += step; m -= step; cont += step; daily += step;
          if (daily >= REST_AFTER) { t += REST; daily = 0; cont = 0; } else { t += BRK; cont = 0; }
        }
        city = c;
      }
      r.leg[q] = legKm;
      r.arr[q] = t;
      let late = 0, wait = 0;
      const from = isDel ? oDF[o] : oPF[o];
      if (from >= 0) {
        lastTW = q;
        const to = (isDel ? oDT[o] : oPT[o]) - margin;
        if (t < from) { wait = from - t; idle += wait; t = from; }
        else if (t > to) late = t - to;
      }
      r.wait[q] = wait;
      t += SERVICE; idle += SERVICE;
      if (isDel) {
        load -= oW[o]; cnt--;
        const lp = lateP[o];
        const worst = lp > late ? lp : late;
        if (worst > MAXLATE) tooLate++;
        else if (worst > 0) {
          count++; lateOrders++; lateMin += lp + late;
          value += oVal[o] * (1 - lossPerMin * worst);
          if (lp > 0 && late > 0) ambig++;                    // late at both stops: not observable
        } else { count++; value += oVal[o]; }
      } else {
        load += oW[o]; cnt++;
        lateP[o] = late;
      }
    }
    r.cnt[n] = cnt; r.load[n] = load; r.emptyPre[n] = emptyAcc; r.emptyPre[n + 1] = emptyAcc;
    r.sT[n] = t; r.sCont[n] = cont; r.sDaily[n] = daily; r.sIdle[n] = idle;
    r.city[n] = city; r.leg[n] = 0; r.arr[n] = t; r.wait[n] = 0;
    r.km = km; r.loadedKm = loaded;
    r.value = value; r.count = count; r.lateMin = lateMin; r.lateOrders = lateOrders; r.tooLate = tooLate;
    r.lastTW = lastTW; r.ambig = ambig; r.finish = n > 0 ? t : 0;

    // Forward time slack: how many minutes later could the truck reach stop q without any
    // window at or after q being missed (waiting further down the route absorbs delay).
    const slack = r.slack;
    slack[n] = INF; slack[n + 1] = INF;
    for (let q = n - 1; q >= 0; q--) {
      const s = stops[q], o = s >> 1;
      let sl = slack[q + 1];
      if (sl < INF) sl += r.wait[q];
      const from = s & 1 ? oDF[o] : oPF[o];
      if (from >= 0) {
        const room = ((s & 1 ? oDT[o] : oPT[o]) - margin) - r.arr[q];
        if (room < sl) sl = room;
      }
      slack[q] = sl;
    }
  }

  /**
   * Would inserting order `o` (pickup before position i, delivery before position j, in the
   * numbering of the current route) keep every time window on time?
   *
   * Only called for routes that are currently free of lateness. It replays the route from
   * position i with the two new stops spliced in and stops as soon as no window lies ahead.
   * Returns true when nothing is late; the caller then knows the route's value simply grows
   * by the order's value. On any lateness it returns false and the caller falls back to the
   * exact (slower) evaluation.
   */
  insertionKeepsTime(r, o, i, j) {
    const scn = this.scn, R = this.R;
    const nC = scn.nC, drv = scn.drive;
    const oP = scn.oP, oD = scn.oD, oPF = scn.oPF, oPT = scn.oPT, oDF = scn.oDF, oDT = scn.oDT;
    const margin = this.margin, stops = r.stops, n = r.n;
    const BRK_AFTER = R.breakAfterMin, BRK = R.breakMin, REST_AFTER = R.restAfterMin, REST = R.restMin;
    const PAUSE = R.pauseAsBreakMin, SERVICE = R.serviceMin;

    // virtual sequence: [pickup o] stops[i..j) [delivery o] stops[j..]; find its last relevant element
    const total = n - i + 2;
    let last = r.lastTW >= i ? (r.lastTW >= j ? r.lastTW - i + 2 : r.lastTW - i + 1) : -1;
    if (oDF[o] >= 0) { const v = j - i + 1; if (v > last) last = v; }
    else if (oPF[o] >= 0 && last < 0) last = 0;
    if (last < 0) return true;
    if (last >= total) last = total - 1;

    // resume from the cached clock just before position i
    let city = i === 0 ? scn.tStart[r.k] : r.city[i - 1];
    let t = r.sT[i], cont = r.sCont[i], daily = r.sDaily[i], idle = r.sIdle[i];
    const delV = j - i + 1;
    for (let v = 0; v <= last; v++) {
      let s;
      if (v === 0) s = o << 1;
      else if (v < delV) s = stops[i + v - 1];
      else if (v === delV) s = (o << 1) | 1;
      else s = stops[i + v - 2];
      const oo = s >> 1, isDel = s & 1;
      const c = isDel ? oD[oo] : oP[oo];
      if (c !== city) {
        if (idle >= REST) { daily = 0; cont = 0; }
        else if (idle >= PAUSE) cont = 0;
        if (daily >= REST_AFTER) { t += REST - idle; daily = 0; cont = 0; }
        else if (cont >= BRK_AFTER) { t += BRK - idle; cont = 0; }
        idle = 0;
        let m = drv[city * nC + c];
        for (;;) {
          let step = BRK_AFTER - cont;
          const toRest = REST_AFTER - daily;
          if (toRest < step) step = toRest;
          if (m <= step) { t += m; cont += m; daily += m; break; }
          t += step; m -= step; cont += step; daily += step;
          if (daily >= REST_AFTER) { t += REST; daily = 0; cont = 0; } else { t += BRK; cont = 0; }
        }
        city = c;
      }
      const from = isDel ? oDF[oo] : oPF[oo];
      if (from >= 0) {
        if (t < from) { idle += from - t; t = from; }
        else if (t > (isDel ? oDT[oo] : oPT[oo]) - margin) return false;
      }
      t += SERVICE; idle += SERVICE;
    }
    return true;
  }

  /** Build `out` = route `r` with order `o` inserted at (i, j) and simulate it exactly. */
  simulateWithInsertion(r, o, i, j, out = this.scratch) {
    const src = r.stops, dst = out.stops, n = r.n;
    out.k = r.k;
    let w = 0;
    for (let q = 0; q < i; q++) dst[w++] = src[q];
    dst[w++] = o << 1;
    for (let q = i; q < j; q++) dst[w++] = src[q];
    dst[w++] = (o << 1) | 1;
    for (let q = j; q < n; q++) dst[w++] = src[q];
    out.n = w;
    this.simulate(out);
    return out;
  }

  /** Build `out` = route `r` without order `o` and simulate it exactly. */
  simulateWithoutOrder(r, o, out = this.scratch) {
    const src = r.stops, dst = out.stops, n = r.n;
    out.k = r.k;
    let w = 0;
    for (let q = 0; q < n; q++) if (src[q] >> 1 !== o) dst[w++] = src[q];
    out.n = w;
    this.simulate(out);
    return out;
  }
}
