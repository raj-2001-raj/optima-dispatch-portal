/** Presentation timeline built from the scoring engine's own driver clock. */
import { newClock, advanceDriving, standStill } from './simulator.mjs?v=224b5f54105168e9';
import { DEFAULT_RULES, driveMinutes } from './rules.mjs?v=224b5f54105168e9';

export function routeModel(raw, simulation, rules = DEFAULT_RULES) {
  const weights = new Map(raw.orders.map(o => [o.id, o.weight_kg]));
  const outcomes = simulation.outcomes instanceof Map ? simulation.outcomes : new Map(Object.entries(simulation.outcomes));
  return simulation.metrics.trucks.map(t => {
    const truck = raw.trucks.find(x => x.id === t.truck), clock = newClock(), timeline = [];
    let previous = truck.start_city, departure = 0, load = 0;
    const stops = t.schedule.map((stop, index) => {
      const before = load, driveStart = clock.drive;
      const driving = driveMinutes(raw.matrix[previous][stop.city], rules.speedKmh);
      advanceDriving(clock, driving, rules, segment => timeline.push({ ...segment,
        from: previous, to: stop.city, fractionFrom: (segment.driveFrom - driveStart) / driving,
        fractionTo: (segment.driveTo - driveStart) / driving, load: before, order: stop.order, index }));
      if (clock.t !== stop.arrival_min) throw new Error(`Replay clock differs from schedule for ${truck.id}, stop ${index + 1}`);
      const stationary = (duration, state) => {
        if (duration > 0) timeline.push({ state, start: clock.t, end: clock.t + duration,
          from: stop.city, to: stop.city, fractionFrom: 1, fractionTo: 1, load: before, order: stop.order, index });
        standStill(clock, duration);
      };
      stationary(stop.wait_min, 'Waiting');
      stationary(stop.departure_min - clock.t, stop.action === 'pickup' ? 'Loading' : 'Unloading');
      load += (stop.action === 'pickup' ? 1 : -1) * weights.get(stop.order);
      const item = { ...stop, from: previous, start: departure, loadBefore: before, loadAfter: load,
        fulfilled: stop.action === 'delivery' && ['on_time', 'late'].includes(outcomes.get(stop.order)?.status) };
      previous = stop.city; departure = stop.departure_min;
      return item;
    });
    return { ...t, ...truck, stops, timeline };
  });
}
export function truckAt(route, minute) {
  const segment = route.timeline.find(s => minute < s.end);
  if (segment) {
    const progress = Math.max(0, Math.min(1, (minute - segment.start) / (segment.end - segment.start)));
    return { ...segment, fraction: segment.fractionFrom + (segment.fractionTo - segment.fractionFrom) * progress };
  }
  const end = route.stops.at(-1)?.city ?? route.start_city;
  return { from: end, to: end, fraction: 1, load: route.stops.at(-1)?.loadAfter ?? 0,
    state: 'Complete', order: '', index: route.stops.length, start: route.finish_min, end: route.finish_min };
}
export function deliveredAt(routes, minute) {
  return routes.reduce((sum, r) => sum + r.stops.filter(s => s.fulfilled && s.departure_min <= minute).length, 0);
}
export function clockLabel(minute) {
  const total = Math.max(0, Math.floor(minute)) + 360;
  return `Day ${Math.floor(total / 1440) + 1} · ${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
