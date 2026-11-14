import { Insertion } from './insertion.mjs?v=293d5e31c4ab94c6';

/** Exhaustive insertion followed by single-order ejection/reinsertion. This attacks the
 * unassigned pool directly instead of waiting for random destruction to free a slot. */
export function recover(search, sol, { deadline = Infinity, maxEjections = 200 } = {}) {
  const s = search.scn, ins = search.inserter, probe = new Insertion(), chosen = new Insertion();
  const trial = sol.clone();
  let recovered = 0, attempts = 0;
  const put = (target, o, trucks) => {
    let kBest = -1; chosen.clear();
    for (const k of trucks) {
      if (performance.now() >= deadline) break;
      if (ins.bestExact(target, o, k, probe, deadline) && probe.val > chosen.val) {
        kBest = k; Object.assign(chosen, probe);
      }
    }
    if (kBest < 0) return false;
    target.insert(o, kBest, chosen.i, chosen.j);
    return true;
  };
  const trucksFor = o => search.feasibility?.allowed[o] ?? Array.from({ length: s.nT }, (_, k) => k).filter(k => s.compat[k * s.nO + o]);
  for (const o of sol.unassigned().sort((a, b) => trucksFor(a).length - trucksFor(b).length)) {
    if (performance.now() >= deadline) break;
    trial.copyFrom(sol);
    if (put(trial, o, trucksFor(o)) && trial.N > sol.N) { sol.copyFrom(trial); recovered++; continue; }
    for (const k of trucksFor(o)) {
      const blockers = [...new Set(sol.routes[k].stops.subarray(0, sol.routes[k].n).map(code => code >> 1))];
      for (const b of blockers) {
        if (++attempts > maxEjections || performance.now() >= deadline) return { recovered, attempts };
        trial.copyFrom(sol); trial.remove(b);
        if (!put(trial, o, [k]) || !put(trial, b, trucksFor(b))) continue;
        if (trial.N > sol.N) { sol.copyFrom(trial); recovered++; break; }
      }
      if (sol.where[o] >= 0) break;
    }
  }
  return { recovered, attempts };
}
