/**
 * Destroy operators: each one takes `q` orders out of the plan so that the repair step can
 * put them back differently. Having several, each with its own idea of "which orders belong
 * together", is what lets the search restructure a plan instead of polishing it.
 *
 * Every operator returns the list of removed order indices.
 */

/** Pick an index in [0, len) biased towards 0: floor(u^power * len). */
const biased = (rand, len, power) => Math.min(len - 1, Math.floor(rand() ** power * len));

export class Destroy {
  constructor(scn, ev, obj) {
    this.scn = scn; this.ev = ev; this.obj = obj;
    this.neigh = buildNeighbours(scn, Math.min(scn.nO - 1, 40));
    this.mark = new Uint8Array(scn.nO);
    this.ops = [
      { name: 'random', fn: (s, q, r) => this.random(s, q, r) },
      { name: 'related', fn: (s, q, r) => this.related(s, q, r) },
      { name: 'worst', fn: (s, q, r) => this.worst(s, q, r) },
      { name: 'routes', fn: (s, q, r) => this.routes(s, q, r) },
      { name: 'emptyLegs', fn: (s, q, r) => this.emptyLegs(s, q, r) },
      { name: 'city', fn: (s, q, r) => this.city(s, q, r) },
      { name: 'segment', fn: (s, q, r) => this.segment(s, q, r) },
      { name: 'late', fn: (s, q, r) => this.late(s, q, r) },
      { name: 'unassigned', fn: (s, q, r) => this.unassigned(s, q, r) },
    ];
  }

  #assigned(sol) {
    const out = [];
    for (let o = 0; o < this.scn.nO; o++) if (sol.where[o] >= 0) out.push(o);
    return out;
  }

  #commit(sol, picked) { sol.removeMany(picked); return picked; }

  /** Free the scarce truck needed by a missing order, then repair that order first. */
  unassigned(sol, q, rand) {
    const missing = sol.unassigned().filter(o => this.feasibility?.allowed[o].length);
    if (!missing.length) return this.related(sol, q, rand);
    missing.sort((a, b) => this.feasibility.allowed[a].length - this.feasibility.allowed[b].length);
    const o = missing[biased(rand, missing.length, 2)], trucks = this.feasibility.allowed[o];
    const k = trucks[Math.floor(rand() * trucks.length)], r = sol.routes[k];
    const picked = [...new Set(Array.from(r.stops.subarray(0, r.n), code => code >> 1))];
    this.focus = o;
    if (!picked.length) return [];
    return this.#commit(sol, picked);
  }

  /** Grow `picked` up to q orders by repeatedly adding a neighbour of something already picked. */
  #growRelated(sol, picked, q, rand) {
    const mark = this.mark; mark.fill(0);
    for (const o of picked) mark[o] = 1;
    let guard = 0;
    while (picked.length < q && guard++ < 8 * q) {
      const base = picked[Math.floor(rand() * picked.length)];
      const cand = [];
      for (const x of this.neigh[base]) { if (sol.where[x] >= 0 && !mark[x]) { cand.push(x); if (cand.length >= 12) break; } }
      if (!cand.length) continue;
      const x = cand[biased(rand, cand.length, 3)];
      mark[x] = 1; picked.push(x);
    }
    return picked;
  }

  /** Uniformly random orders: pure diversification. */
  random(sol, q, rand) {
    const all = this.#assigned(sol), picked = [];
    while (picked.length < q && all.length) {
      const i = Math.floor(rand() * all.length);
      picked.push(all[i]); all[i] = all[all.length - 1]; all.pop();
    }
    return this.#commit(sol, picked);
  }

  /** Shaw removal: orders with nearby pickups and nearby deliveries can swap places easily. */
  related(sol, q, rand) {
    const all = this.#assigned(sol);
    if (!all.length) return [];
    const picked = [all[Math.floor(rand() * all.length)]];
    this.#growRelated(sol, picked, q, rand);
    return this.#commit(sol, picked);
  }

  /** Orders whose presence costs the most score (i.e. the plan is best off without them). */
  worst(sol, q, rand) {
    const scn = this.scn, ev = this.ev, obj = this.obj;
    const cur = sol.value, list = [];
    for (let o = 0; o < scn.nO; o++) {
      const k = sol.where[o];
      if (k < 0) continue;
      const r = sol.routes[k], nr = ev.simulateWithoutOrder(r, o);
      const dKm = nr.km - r.km;
      const without = obj.value(sol.F + nr.value - r.value, sol.N + nr.count - r.count, sol.C + scn.tCost[k] * dKm,
        sol.E + scn.tCo2[k] * dKm, sol.L + nr.loadedKm - r.loadedKm, sol.T + dKm, sol.A + nr.ambig - r.ambig);
      list.push([without - cur, o]);
    }
    list.sort((a, b) => b[0] - a[0]);
    const picked = [];
    while (picked.length < q && list.length) picked.push(list.splice(biased(rand, list.length, 4), 1)[0][1]);
    return this.#commit(sol, picked);
  }

  /** Empty whole trucks: the only way the search can decide that a truck should stay home. */
  routes(sol, q, rand) {
    const used = sol.routes.filter((r) => r.n > 0);
    const picked = [];
    while (picked.length < q && used.length) {
      // prefer routes that are small or drive empty a lot
      let best = 0, bestKey = -Infinity;
      for (let i = 0; i < used.length; i++) {
        const r = used[i];
        const key = (r.km - r.loadedKm) / (r.km + 1) + 2 / (r.n + 2) + rand() * 0.8;
        if (key > bestKey) { bestKey = key; best = i; }
      }
      const r = used.splice(best, 1)[0];
      for (let p = 0; p < r.n; p++) if (!(r.stops[p] & 1)) picked.push(r.stops[p] >> 1);
      if (picked.length >= 1.5 * q) break;
    }
    return this.#commit(sol, picked);
  }

  /** Orders next to a leg the truck drives empty: exactly where loaded-ratio points are lost. */
  emptyLegs(sol, q, rand) {
    const cand = new Set();
    for (const r of sol.routes) {
      for (let p = 0; p < r.n; p++) {
        if (r.cnt[p] === 0 && r.leg[p] > 0) {
          cand.add(r.stops[p] >> 1);
          if (p > 0) cand.add(r.stops[p - 1] >> 1);
        }
      }
    }
    if (!cand.size) return this.related(sol, q, rand);
    const list = [...cand].sort(() => rand() - 0.5);
    const picked = list.slice(0, Math.max(1, Math.min(q, list.length)));
    this.#growRelated(sol, picked, q, rand);
    return this.#commit(sol, picked);
  }

  /** Everything that is picked up or delivered in one city: lets the hub be re-planned. */
  city(sol, q, rand) {
    const scn = this.scn;
    const c = Math.floor(rand() * scn.nC);
    const list = [];
    for (let o = 0; o < scn.nO; o++) if (sol.where[o] >= 0 && (scn.oP[o] === c || scn.oD[o] === c)) list.push(o);
    if (!list.length) return this.random(sol, q, rand);
    list.sort(() => rand() - 0.5);
    const picked = list.slice(0, q);
    this.#growRelated(sol, picked, q, rand);
    return this.#commit(sol, picked);
  }

  /** A stretch of consecutive stops on one truck. */
  segment(sol, q, rand) {
    const used = sol.routes.filter((r) => r.n > 0);
    if (!used.length) return [];
    const picked = [], mark = this.mark; mark.fill(0);
    let guard = 0;
    while (picked.length < q && guard++ < 6) {
      const r = used[Math.floor(rand() * used.length)];
      const len = Math.min(r.n, 2 + Math.floor(rand() * Math.max(2, q - picked.length) * 1.5));
      const a = Math.floor(rand() * (r.n - len + 1));
      for (let p = a; p < a + len; p++) { const o = r.stops[p] >> 1; if (!mark[o]) { mark[o] = 1; picked.push(o); } }
    }
    return this.#commit(sol, picked);
  }

  /** Time-window orders on trucks that run late, plus their neighbours. */
  late(sol, q, rand) {
    const scn = this.scn, picked = [];
    for (const r of sol.routes) {
      if (r.lateMin === 0 && r.tooLate === 0) continue;
      for (let p = 0; p < r.n; p++) {
        const s = r.stops[p], o = s >> 1;
        if (!(s & 1) && (scn.oPF[o] >= 0 || scn.oDF[o] >= 0)) picked.push(o);
      }
    }
    if (!picked.length) return this.related(sol, q, rand);
    picked.sort(() => rand() - 0.5);
    picked.length = Math.min(picked.length, q);
    this.#growRelated(sol, picked, q, rand);
    return this.#commit(sol, picked);
  }
}

/** For every order, the other orders sorted by "pickups close and deliveries close". */
export function buildNeighbours(scn, m) {
  const { nO, nC, dist, oP, oD } = scn;
  const out = [];
  for (let a = 0; a < nO; a++) {
    const list = [];
    for (let b = 0; b < nO; b++) if (b !== a) list.push([dist[oP[a] * nC + oP[b]] + dist[oD[a] * nC + oD[b]], b]);
    list.sort((x, y) => x[0] - y[0]);
    out.push(Int32Array.from(list.slice(0, m), (x) => x[1]));
  }
  return out;
}
