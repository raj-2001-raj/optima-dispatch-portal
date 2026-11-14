/**
 * Adaptive Large Neighbourhood Search with simulated-annealing acceptance.
 *
 *   repeat
 *     take a copy of the current plan
 *     DESTROY: remove q orders (which ones is decided by one of 9 operators)
 *     REPAIR : put them back with greedy / regret-2 / regret-3 insertion
 *     accept the result if it is better - or, with a probability that shrinks over time,
 *     even if it is slightly worse (that is what gets the search out of local optima)
 *     operators that keep producing improvements are chosen more often
 *
 * The plan is judged by the organizers' own score formula at every step (see solution.mjs).
 */
import { rng32 } from '../core/rng.mjs?v=224b5f54105168e9';
import { Evaluator } from './route.mjs?v=224b5f54105168e9';
import { Objective, Solution } from './solution.mjs?v=224b5f54105168e9';
import { Inserter } from './insertion.mjs?v=224b5f54105168e9';
import { Repair } from './repair.mjs?v=224b5f54105168e9';
import { Destroy } from './destroy.mjs?v=224b5f54105168e9';
import { LocalSearch } from './localsearch.mjs?v=224b5f54105168e9';
import { lateFactor } from '../core/rules.mjs?v=224b5f54105168e9';
import { Feasibility } from './feasibility.mjs?v=224b5f54105168e9';
import { recover } from './recovery.mjs?v=224b5f54105168e9';

const REPAIR_OPS = [
  { name: 'greedy', k: 1, noise: 0 },
  { name: 'regret-2', k: 2, noise: 0 },
  { name: 'regret-3', k: 3, noise: 0 },
  { name: 'greedy+noise', k: 1, noise: 0.6 },
  { name: 'regret-2+noise', k: 2, noise: 0.4 },
];
// classic ALNS reward scheme
const REWARD_BEST = 33, REWARD_BETTER = 9, REWARD_ACCEPTED = 13;
const SEGMENT = 60, REACTION = 0.2, MIN_WEIGHT = 0.15;

export class Search {
  /**
   * @param {object} scn scenario
   * @param {{seed?:number, margin?:number, wCost?:number, wCo2?:number, tempStart?:number, tempEnd?:number}} [opts]
   */
  constructor(scn, opts = {}) {
    this.scn = scn;
    this.opts = { seed: 1, margin: 0, tempStart: 0.6, tempEnd: 0.004, ...opts };
    this.rand = rng32(this.opts.seed * 2654435761 + 17);
    this.ev = new Evaluator(scn, { margin: this.opts.margin });
    this.obj = new Objective(scn, { wCost: this.opts.wCost, wCo2: this.opts.wCo2,
      wAmbig: this.opts.wAmbig, fulfillmentBonus: this.opts.fulfillmentFirst ? 1000 : 0 });
    this.feasibility = opts.feasibility ?? new Feasibility(scn);
    this.inserter = new Inserter(scn, this.ev, this.obj);
    this.inserter.feasibility = this.feasibility;
    this.repair = new Repair(scn, this.ev, this.obj, this.inserter);
    this.destroy = new Destroy(scn, this.ev, this.obj);
    this.destroy.feasibility = this.feasibility;
    this.ls = new LocalSearch(scn, this.ev, this.obj, this.inserter, this.destroy.neigh);
    this.cur = new Solution(scn, this.ev, this.obj);
    this.cand = new Solution(scn, this.ev, this.obj);
    this.best = new Solution(scn, this.ev, this.obj);
    // Export by fulfilled count (when enabled), then actual challenge score.
    this.scoreBest = new Solution(scn, this.ev, this.obj);
    this.dW = this.destroy.ops.map(() => 1); this.dS = this.dW.map(() => 0); this.dU = this.dW.map(() => 0);
    this.rW = REPAIR_OPS.map(() => 1); this.rS = this.rW.map(() => 0); this.rU = this.rW.map(() => 0);
    this.iterations = 0; this.accepted = 0; this.improved = 0;
    this.sinceBest = 0;
    this.history = [];
    this.ready = false;
  }

  /** Build a first plan from nothing: regret insertion of every order, then local search. */
  construct() {
    const { scn, rand } = this;
    const all = [...Array(scn.nO).keys()];
    const sol = this.cur;
    sol.loadPlan({});
    // seed 1 builds the deterministic "textbook" plan; other seeds add noise for diversity
    const noisy = this.opts.seed > 1;
    if (this.opts.constraintFirst) this.repair.run(sol, this.feasibility.windowed, 3, noisy ? 0.2 : 0, rand);
    this.repair.run(sol, all, noisy ? 1 + Math.floor(rand() * 3) : 2, noisy ? 0.5 * rand() : 0, rand);
    sol.refreshTotals();
    if (!this.ready) this.scoreBest.copyFrom(sol);
    else this.#keepScore(sol);
    this.ls.run(sol, rand);
    sol.refreshTotals();
    this.best.copyFrom(sol);
    this.#keepScore(sol);
    this.ready = true;
    return sol;
  }

  /** Continue from a given plan (used to pass the best plan between seeds). */
  adopt(plan, { onlyIfBetter = false } = {}) {
    const incoming = this.cand.loadPlan(plan);
    if (!this.ready) { this.cur.copyFrom(incoming); this.best.copyFrom(incoming); this.scoreBest.copyFrom(incoming); this.ready = true; return true; }
    this.#keepScore(incoming);
    if (incoming.value > this.best.value + 1e-9) this.best.copyFrom(incoming);
    if (onlyIfBetter && incoming.value <= this.cur.value) return false;
    this.cur.copyFrom(incoming);
    return true;
  }

  #keepScore(sol) {
    const score = this.#planScore(sol), fulfilled = this.opts.margin ? this.actualCount : sol.N;
    const bestScore = this.#planScore(this.scoreBest), bestFulfilled = this.opts.margin ? this.actualCount : this.scoreBest.N;
    if (this.opts.fulfillmentFirst && fulfilled !== bestFulfilled) {
      if (fulfilled < bestFulfilled) return false;
      this.scoreBest.copyFrom(sol);
      return true;
    }
    if (score > bestScore + 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 && sol.value > this.scoreBest.value)) {
      this.scoreBest.copyFrom(sol);
      return true;
    }
    return false;
  }

  // A safety margin changes search preferences, never the score we export. Arrival times
  // are unchanged by the margin; recalculate fulfilled value using the original windows.
  #planScore(sol) {
    if (!this.opts.margin) return sol.score;
    const scn = this.scn;
    const late = this.actualLate ??= new Int32Array(scn.nO);
    let value = 0, count = 0;
    for (const r of sol.routes) for (let q = 0; q < r.n; q++) {
      const s = r.stops[q], o = s >> 1, delivery = s & 1;
      const to = delivery ? scn.oDT[o] : scn.oPT[o];
      const min = to < 0 ? 0 : Math.max(0, r.arr[q] - to);
      if (!delivery) late[o] = min;
      else {
        const factor = lateFactor(Math.max(late[o], min));
        if (factor > 0) { value += scn.oVal[o] * factor; count++; }
      }
    }
    this.actualCount = count;
    return this.obj.score(value, count, sol.C, sol.E, sol.L, sol.T);
  }

  #roulette(weights) {
    let sum = 0;
    for (const w of weights) sum += w;
    let x = this.rand() * sum;
    for (let i = 0; i < weights.length; i++) { x -= weights[i]; if (x <= 0) return i; }
    return weights.length - 1;
  }

  #adapt() {
    for (const [W, S, U] of [[this.dW, this.dS, this.dU], [this.rW, this.rS, this.rU]]) {
      for (let i = 0; i < W.length; i++) {
        if (U[i] > 0) W[i] = Math.max(MIN_WEIGHT, (1 - REACTION) * W[i] + (REACTION * S[i]) / U[i]);
        S[i] = 0; U[i] = 0;
      }
    }
  }

  #record(startedAt) {
    const score = this.#planScore(this.scoreBest), fulfilled = this.opts.margin ? this.actualCount : this.scoreBest.N;
    this.history.push({ ms: Math.round(performance.now() - startedAt), score, fulfilled, value: this.best.value });
  }

  /**
   * Run until `deadline` (performance.now() clock) or for `maxIterations`.
   * `p0`..`p1` is the slice of the overall cooling schedule this call covers (0 = hot, 1 = cold).
   */
  run({ deadline = Infinity, maxIterations = Infinity, p0 = 0, p1 = 1, clockStart = performance.now(), onProgress } = {}) {
    if (!this.ready) this.construct();
    const { scn, rand, destroy, repair, ls } = this;
    const { tempStart, tempEnd } = this.opts;
    const n = scn.nO;
    const qMin = Math.max(2, Math.round(0.02 * n));
    const qMax = Math.max(qMin + 2, Math.min(60, Math.round(0.2 * n)));
    const t0 = performance.now();
    let nextProgress = t0 + 250;
    const span = Number.isFinite(deadline) ? Math.max(1, deadline - t0) : null;
    let cur = this.cur, cand = this.cand;
    const best = this.best;
    if (!this.history.length) this.#record(clockStart);

    for (let it = 0; it < maxIterations; it++) {
      const now = performance.now();
      if (now >= deadline) break;
      const frac = span ? (now - t0) / span : maxIterations < Infinity ? it / maxIterations : 0;
      const temp = tempStart * (tempEnd / tempStart) ** (p0 + (p1 - p0) * frac);

      cand.copyFrom(cur);
      const q = qMin + Math.floor((qMax - qMin + 1) * rand() * rand());
      const d = this.#roulette(this.dW), rp = this.#roulette(this.rW);
      destroy.focus = -1;
      const removed = destroy.ops[d].fn(cand, q, rand);
      if (destroy.focus >= 0) repair.run(cand, [destroy.focus], 1, 0, rand);
      const pool = cand.unassigned();
      repair.run(cand, pool, REPAIR_OPS[rp].k, REPAIR_OPS[rp].noise, rand);
      cand.refreshTotals();
      let scoreImproved = this.#keepScore(cand);
      this.dU[d]++; this.rU[rp]++;
      this.iterations++;

      let reward = 0;
      const delta = cand.value - cur.value;
      // a candidate that comes close to the best plan is worth polishing before judging it
      if (cand.value > best.value - 0.05) { ls.relocate(cand, rand, deadline); cand.refreshTotals(); }
      scoreImproved = this.#keepScore(cand) || scoreImproved;
      if (cand.value > best.value + 1e-9) {
        ls.run(cand, rand, deadline, { swaps: false });
        cand.refreshTotals();
        this.#keepScore(cand);
        best.copyFrom(cand);
        this.improved++; this.sinceBest = 0; reward = REWARD_BEST;
        this.#record(clockStart);
      } else {
        this.sinceBest++;
        if (scoreImproved) this.#record(clockStart);
      }

      if (cand.value >= cur.value || rand() < Math.exp((cand.value - cur.value) / temp)) {
        if (!reward) reward = delta > 1e-9 ? REWARD_BETTER : REWARD_ACCEPTED;
        const swap = cur; cur = cand; cand = swap;
        this.accepted++;
      }
      this.dS[d] += reward; this.rS[rp] += reward;
      if (this.iterations % SEGMENT === 0) this.#adapt();
      // a long dry spell: go back to the best plan and search around it again
      if (this.sinceBest > 0 && this.sinceBest % 1500 === 0) cur.copyFrom(best);
      void removed;
      if (onProgress && now >= nextProgress) {
        onProgress(this.summary());
        nextProgress = now + 250;
      }
    }
    this.cur = cur; this.cand = cand;
    return this.summary();
  }

  /** Thorough final polish of the best plan. */
  polish(deadline = Infinity) {
    this.ls.run(this.best, this.rand, deadline);
    this.best.refreshTotals();
    this.#keepScore(this.best);
    return this.summary();
  }

  recover(options = {}) {
    const trial = this.scoreBest.clone();
    const result = recover(this, trial, options);
    trial.refreshTotals();
    this.#keepScore(trial);
    if (trial.value > this.best.value) this.best.copyFrom(trial);
    return result;
  }

  summary() {
    const b = this.scoreBest;
    const score = this.#planScore(b), fulfilled = this.opts.margin ? this.actualCount : b.N;
    return {
      plan: b.toPlan(), value: b.value, score, fulfilled,
      unassigned: this.scn.nO - b.assigned,
      iterations: this.iterations, accepted: this.accepted, improved: this.improved,
      operators: {
        destroy: Object.fromEntries(this.destroy.ops.map((o, i) => [o.name, +this.dW[i].toFixed(2)])),
        repair: Object.fromEntries(REPAIR_OPS.map((o, i) => [o.name, +this.rW[i].toFixed(2)])),
      },
      history: this.history,
    };
  }
}
