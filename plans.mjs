import { buildScenario } from './engine/core/scenario.mjs?v=4ed9f685a193fe36';
import { simulatePlan } from './engine/core/simulator.mjs?v=4ed9f685a193fe36';
import { extractPlan } from './engine/core/plan.mjs?v=4ed9f685a193fe36';

export const PROPOSALS_STORAGE_ID = 'optima.proposed-plans.v1';
export function validateImportedPlan(value, scenarios, selectedId) {
  const id = value?.scenario ?? selectedId;
  const item = scenarios.find(s => s.id === id);
  if (!item) throw new Error('This file refers to an unknown order set. Choose one of the available order sets.');
  if (value?.fingerprint && value.fingerprint !== item.fingerprint)
    throw new Error('This plan was created for different scenario data. Export a plan for the current order set.');
  const plan = extractPlan(value);
  if (!Object.values(plan).some(stops => stops.length)) throw new Error('This file contains no route stops. Choose an exported plan JSON file.');
  const simulation = simulatePlan(buildScenario(item.raw), plan);
  if (!simulation.validation.is_valid) throw new Error(simulation.validation.violations[0]?.message ?? 'The plan contains scheduling violations.');
  return { item, plan, simulation };
}
export function restoreProposals(storage, scenarios) {
  const proposals = new Map();
  try {
    const saved = JSON.parse(storage.getItem(PROPOSALS_STORAGE_ID) ?? '[]');
    if (!Array.isArray(saved)) return proposals;
    for (const entry of saved) {
      try {
        if (!entry.fingerprint) continue;
        const { item, plan } = validateImportedPlan(entry, scenarios, entry.scenario);
        proposals.set(item.id, { plan, origin: entry.origin === 'Imported plan' ? 'Imported plan' : 'Optimized plan' });
      } catch { /* Ignore stale or damaged entries without discarding other saved plans. */ }
    }
  } catch { /* Browsing modes that deny storage can still use the workspace. */ }
  return proposals;
}
export function persistProposals(storage, scenarios, proposals) {
  try {
    storage.setItem(PROPOSALS_STORAGE_ID, JSON.stringify([...proposals].map(([scenario, result]) => ({
      scenario, fingerprint: scenarios.find(s => s.id === scenario).fingerprint, plan: result.plan, origin: result.origin,
    }))));
    return true;
  } catch { return false; }
}
