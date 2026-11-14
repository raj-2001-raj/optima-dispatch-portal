/**
 * Local search: small, exact, strictly improving moves. ALNS finds the right neighbourhood,
 * these moves walk to the top of the hill inside it.
 *
 *   relocate   take one order out and put it back at its best position on any truck
 *              (this also covers "deliver it later so the truck is never empty" and
 *              "pick it up first so the truck leaves its depot loaded");
 *   swap       exchange two related orders between two trucks;
 *   truckSwap  give a whole route to another truck (cheaper per km, cleaner, or simply
 *              standing in the city where the route begins).
 *
 * Every move is evaluated with the real objective and undone unless it helps.
 */
import { Insertion } from './insertion.mjs?v=293d5e31c4ab94c6';

const EPS = 1e-7;

export class LocalSearch {
  constructor(scn, ev, obj, inserter, neigh) {
    this.scn = scn; this.ev = ev; this.obj = obj; this.inserter = inserter; this.neigh = neigh;
    this.saveA = new Int32Array(ev.maxStops); this.saveB = new Int32Array(ev.maxStops);
    this.tmp = new Insertion();
    this.order = Int32Array.from({ length: scn.nO }, (_, i) => i);
  }

  #shuffle(rand) {
    const a = this.order;
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
    return a;
  }

  /** Best insertion of o over all trucks; returns the truck or -1 and leaves the details in this.tmp. */
  #bestAnywhere(sol, o) {
    const t = this.tmp, probe = this.probe ?? (this.probe = new Insertion());
    let bk = -1, bv = -Infinity, bi = 0, bj = 0;
    for (let k = 0; k < this.scn.nT; k++) {
      if (this.inserter.best(sol, o, k, probe) && probe.val > bv) { bv = probe.val; bk = k; bi = probe.i; bj = probe.j; }
    }
    t.val = bv; t.i = bi; t.j = bj;
    return bk;
  }

  /** One pass over all orders. Returns the number of improving moves. */
  relocate(sol, rand, deadline = Infinity) {
    const scn = this.scn, save = this.saveA;
    let moves = 0;
    const order = this.#shuffle(rand);
    for (let x = 0; x < order.length; x++) {
      const o = order[x], k0 = sol.where[o];
      if ((x & 15) === 0 && performance.now() > deadline) break;
      const before = sol.value;
      let n0 = 0;
      if (k0 >= 0) {
        const r0 = sol.routes[k0];
        n0 = r0.n; save.set(r0.stops.subarray(0, n0));
        sol.remove(o);
      }
      const k = this.#bestAnywhere(sol, o);
      if (k >= 0 && this.tmp.val > before + EPS) { sol.insert(o, k, this.tmp.i, this.tmp.j); moves++; }
      else if (k0 >= 0) sol.setRoute(k0, save, n0);
    }
    return moves;
  }

  /** Exchange pairs of related orders that sit on different trucks. */
  swap(sol, rand, deadline = Infinity, width = 8) {
    const scn = this.scn, nO = scn.nO, sa = this.saveA, sb = this.saveB, t = this.tmp;
    let moves = 0;
    const order = this.#shuffle(rand);
    for (let x = 0; x < order.length; x++) {
      const a = order[x];
      if (performance.now() > deadline) break;
      const list = this.neigh[a];
      for (let y = 0; y < width && y < list.length; y++) {
        const b = list[y];
        const ka = sol.where[a], kb = sol.where[b];
        if (ka < 0 || kb < 0 || ka === kb || a > b) continue;
        if (!scn.compat[kb * nO + a] || !scn.compat[ka * nO + b]) continue;
        const before = sol.value;
        const ra = sol.routes[ka], rb = sol.routes[kb];
        const na = ra.n, nb = rb.n;
        sa.set(ra.stops.subarray(0, na)); sb.set(rb.stops.subarray(0, nb));
        sol.remove(a); sol.remove(b);
        let ok = this.inserter.best(sol, a, kb, t);
        if (ok) { sol.insert(a, kb, t.i, t.j); ok = this.inserter.best(sol, b, ka, t); }
        if (ok) sol.insert(b, ka, t.i, t.j);
        if (ok && sol.value > before + EPS) { moves++; continue; }
        sol.setRoute(ka, sa, na); sol.setRoute(kb, sb, nb);
      }
    }
    return moves;
  }

  /** Can truck k legally drive this stop list (type of every order, capacity at every moment)? */
  #fits(k, stops, n) {
    const scn = this.scn, cap = scn.tCap[k];
    let load = 0;
    for (let q = 0; q < n; q++) {
      const s = stops[q], o = s >> 1;
      if (s & 1) load -= scn.oW[o];
      else { if (!scn.compat[k * scn.nO + o]) return false; load += scn.oW[o]; if (load > cap) return false; }
    }
    return true;
  }

  /** Try exchanging the complete routes of every pair of trucks (an idle truck counts too). */
  truckSwap(sol) {
    const nT = this.scn.nT, sa = this.saveA, sb = this.saveB;
    let moves = 0;
    for (let a = 0; a < nT; a++) for (let b = a + 1; b < nT; b++) {
      const ra = sol.routes[a], rb = sol.routes[b];
      const na = ra.n, nb = rb.n;
      if (na === 0 && nb === 0) continue;
      if (!this.#fits(b, ra.stops, na) || !this.#fits(a, rb.stops, nb)) continue;
      const before = sol.value, lateBefore = ra.tooLate + rb.tooLate;
      sa.set(ra.stops.subarray(0, na)); sb.set(rb.stops.subarray(0, nb));
      sol.setRoute(a, sb, nb); sol.setRoute(b, sa, na);
      if (sol.value > before + EPS && sol.routes[a].tooLate + sol.routes[b].tooLate <= lateBefore) { moves++; continue; }
      sol.setRoute(a, sa, na); sol.setRoute(b, sb, nb);
    }
    return moves;
  }

  /** Run all neighbourhoods until none of them improves (or the deadline passes). */
  run(sol, rand, deadline = Infinity, { swaps = true } = {}) {
    let total = 0;
    for (let round = 0; round < 50; round++) {
      let moves = this.relocate(sol, rand, deadline);
      if (performance.now() > deadline) return total + moves;
      moves += this.truckSwap(sol);
      if (swaps && moves === 0) moves += this.swap(sol, rand, deadline);
      total += moves;
      if (moves === 0 || performance.now() > deadline) break;
    }
    return total;
  }
}
