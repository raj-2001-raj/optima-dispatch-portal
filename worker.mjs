import { buildScenario } from './engine/core/scenario.mjs?v=224b5f54105168e9';
import { optimize } from './engine/solver/runner.mjs?v=224b5f54105168e9';
self.onmessage = ({ data }) => {
  try {
    const result = optimize(buildScenario(data.raw), { ...data.options,
      onProgress: p => self.postMessage({ type: 'progress', progress: { seed: p.seed, seedIndex: p.seedIndex,
        elapsedMs: p.elapsedMs, score: p.score, fulfilled: p.fulfilled, iterations: p.iterations, operators: p.operators } }),
      onRun: run => self.postMessage({ type: 'seed', run: { seed: run.seed, score: run.score, fulfilled: run.fulfilled, iterations: run.iterations, elapsedMs: run.elapsedMs } }) });
    self.postMessage({ type: 'result', result });
  } catch (error) { self.postMessage({ type: 'error', message: error.message }); }
};
