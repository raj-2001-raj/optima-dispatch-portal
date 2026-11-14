import { Search } from './alns.mjs?v=224b5f54105168e9';
import { simulatePlan } from '../core/simulator.mjs?v=224b5f54105168e9';
import { scenarioFingerprint } from '../core/scenario.mjs?v=224b5f54105168e9';
import { TEAM } from '../core/team.mjs?v=224b5f54105168e9';
import { Feasibility } from './feasibility.mjs?v=224b5f54105168e9';

/** Multi-start search; all planning and validation is local. Time is per seed, after construction. */
export function optimize(scn, { seconds = 10, seeds = [1, 2, 3], iterations,
  margin = 0, wCost = 20, wCo2 = 15, strategy = 'portfolio', fulfillmentFirst = true, warmPlan, onRun = () => {}, onProgress } = {}) {
  if (!Array.isArray(seeds) || !seeds.length || seeds.some(s => !Number.isSafeInteger(s) || s < 1)) throw new Error('Seeds must be positive integers.');
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Seconds must be positive.');
  if (iterations !== undefined && (!Number.isSafeInteger(iterations) || iterations < 0)) throw new Error('Iterations must be a nonnegative integer.');
  if (![margin, wCost, wCo2].every(x => Number.isFinite(x) && x >= 0)) throw new Error('Margin and objective weights must be nonnegative.');
  if (!['portfolio', 'efficient', 'score'].includes(strategy)) throw new Error('Strategy must be portfolio, efficient or score.');
  if (warmPlan && !simulatePlan(scn, warmPlan).validation.is_valid) throw new Error('The resume plan is invalid for this scenario.');
  const started = performance.now(), runs = [];
  const feasibility = new Feasibility(scn);
  const fulfillmentBound = feasibility.upperBound().upperBound;
  let winner;
  for (const [seedIndex, seed] of seeds.entries()) {
    const start = performance.now();
    const factor = strategy === 'score' ? 0 : strategy === 'efficient' ? 1 : [1, 0.1, 0][seedIndex % 3];
    const search = new Search(scn, { seed, margin, wCost: wCost * factor, wCo2: wCo2 * factor,
      wAmbig: 0, fulfillmentFirst, constraintFirst: true, feasibility });
    search.construct();
    if (warmPlan) search.adopt(warmPlan, { onlyIfBetter: true });
    if (winner) search.adopt(winner.plan, { onlyIfBetter: true });
    const initialScore = search.summary().score;
    const initialFulfilled = search.summary().fulfilled;
    const constructionMs = performance.now() - start;
    const progress = onProgress ? summary => onProgress({ seed, seedIndex, seedsTotal: seeds.length,
      elapsedMs: performance.now() - started, ...summary }) : undefined;
    progress?.(search.summary());
    const deadline = performance.now() + seconds * 1000;
    if (iterations !== undefined) search.run({ maxIterations: iterations, clockStart: start, onProgress: progress });
    else search.run({ deadline: deadline - Math.min(1000, seconds * 100), clockStart: start, onProgress: progress });
    const recovery = iterations === 0 || search.summary().fulfilled >= fulfillmentBound
      ? { recovered: 0, attempts: 0 } : search.recover({ deadline: iterations === undefined ? deadline : Infinity });
    // Use time left after recovery to search around the improved plan.
    if (iterations === undefined && performance.now() < deadline) {
      search.adopt(search.summary().plan, { onlyIfBetter: true });
      search.run({ deadline, p0: 0.7, p1: 1, clockStart: start, onProgress: progress });
    }
    search.scoreBest.check();
    const summary = search.summary();
    progress?.(summary);
    const simulation = simulatePlan(scn, summary.plan);
    if (!simulation.validation.is_valid || Math.abs(simulation.exact.score - summary.score) > 1e-7) {
      throw new Error('Solver output disagrees with the reference simulator.');
    }
    const run = { seed, initialScore, initialFulfilled, score: simulation.exact.score, value: summary.value,
      constructionMs: Math.round(constructionMs), elapsedMs: Math.round(performance.now() - start),
      iterations: summary.iterations, accepted: summary.accepted, improved: summary.improved,
      fulfilled: simulation.metrics.orders_fulfilled, unassigned: summary.unassigned,
      wCost: wCost * factor, wCo2: wCo2 * factor, recovery, operators: summary.operators,
      history: [...summary.history, { ms: Math.round(performance.now() - start), score: summary.score, fulfilled: summary.fulfilled, value: summary.value }] };
    runs.push(run);
    const samePriority = !winner || !fulfillmentFirst || summary.fulfilled === winner.fulfilled;
    if (!winner || (fulfillmentFirst && summary.fulfilled > winner.fulfilled) || (samePriority &&
        (summary.score > winner.score + 1e-9 || (Math.abs(summary.score - winner.score) <= 1e-9 &&
          simulation.metrics.total_cost + simulation.metrics.total_co2 < winner.simulation.metrics.total_cost + winner.simulation.metrics.total_co2)))) {
      winner = { ...summary, seed, simulation };
    }
    onRun(run, { plan: summary.plan, simulation });
  }
  return { version: 1, team: TEAM, scenario: scn.id, fingerprint: scenarioFingerprint(scn),
    createdAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - started),
    settings: { seconds: iterations === undefined ? seconds : null, iterations: iterations ?? null, seeds, margin, wCost, wCo2, strategy, fulfillmentFirst },
    seed: winner.seed, score: winner.simulation.score, exactScore: winner.simulation.exact.score,
    plan: winner.plan, validation: winner.simulation.validation, metrics: winner.simulation.metrics,
    breakdown: winner.simulation.breakdown, outcomes: Object.fromEntries(winner.simulation.outcomes),
    feasibility: feasibility.report(winner.plan), runs };
}
