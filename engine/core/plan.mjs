/** Accept a submission body or an artifact produced by solve/benchmark. */
export function extractPlan(input) {
  const plan = input?.plan ?? input;
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('A plan must be an object keyed by truck ID.');
  for (const [truck, stops] of Object.entries(plan)) {
    if (!Array.isArray(stops)) throw new Error(`${truck}: stops must be an array.`);
    for (const [i, stop] of stops.entries()) {
      if (!stop || typeof stop.order !== 'string' || !['pickup', 'delivery'].includes(stop.action)) {
        throw new Error(`${truck} stop ${i}: expected { action: "pickup"|"delivery", order: "order ID" }.`);
      }
    }
  }
  return plan;
}
