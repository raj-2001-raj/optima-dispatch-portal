/**
 * Reference simulator: a local "digital twin" of the organizers' API.
 *
 * Given a scenario and a plan in the exact submission format, it reproduces what
 * POST /Submissions/{id}/Validate, /Simulate and /Score return: rule violations, per-stop
 * schedule (arrival / wait / late / departure), per-truck and global metrics, the score
 * breakdown and the final score.
 *
 * Why this file is the most important one in the repository: on `scenario_competitive` a team
 * may call Simulate and Score only three times each. Every optimisation decision therefore
 * has to be taken against this model, and the model has to agree with the server exactly.
 * `test/fixtures` holds recorded server responses and `test/simulator.test.mjs` replays them.
 *
 * This implementation favours clarity over speed. The solver uses `solver/route.mjs`,
 * a stripped-down version of the same state machine, and a differential test keeps the two
 * in lock-step.
 */
import { DEFAULT_RULES, lateFactor } from './rules.mjs?v=7ed54c177f2feb1a';
import { TRUCK_TYPES } from './scenario.mjs?v=7ed54c177f2feb1a';

const round = (x, digits) => {
  const f = 10 ** digits;
  return Math.round((x + Number.EPSILON) * f) / f;
};

/**
 * Truck clock. Fields:
 *   t      current minute (0 = Day 1, 06:00)
 *   cont   driving minutes since the last break
 *   daily  driving minutes since the last daily rest
 *   idle   minutes the truck has been standing still since it last drove
 *   drive  total driving minutes,  pause = total break + rest minutes inserted
 */
export const newClock = () => ({ t: 0, cont: 0, daily: 0, idle: 0, drive: 0, pause: 0 });

/**
 * Advance the clock by `minutes` of driving, inserting the legally required pauses.
 *
 * Before the wheels turn, the time just spent standing still is taken into account:
 *   - standing still for >= 45 min was a break, for >= 11 h a daily rest;
 *   - a pause that fell due exactly on arrival is taken at the stop, so only the part not
 *     already covered by waiting/service is added.
 * While driving, a limit reached mid-leg costs the full 45 min / 11 h.
 */
export function advanceDriving(st, minutes, R = DEFAULT_RULES, onSegment) {
  // Observe the same clock transitions used by scoring, including mandatory pauses.
  const emit = (state, duration, driven = 0) => {
    if (duration > 0 && onSegment) onSegment({ state, start: st.t - duration, end: st.t,
      driveFrom: st.drive - driven, driveTo: st.drive });
  };
  if (minutes <= 0) return;
  if (R.idleRest && st.idle >= R.restMin) { st.daily = 0; st.cont = 0; }
  else if (R.idleBreak && st.idle >= R.pauseAsBreakMin) st.cont = 0;
  if (st.daily >= R.restAfterMin) {
    const need = R.restAtArrival === 'credit' ? Math.max(0, R.restMin - st.idle) : R.restMin;
    st.t += need; st.pause += need; st.daily = 0; st.cont = 0;
    emit('Daily rest', need);
  } else if (st.cont >= R.breakAfterMin) {
    const need = R.breakAtArrival === 'credit' ? Math.max(0, R.breakMin - st.idle) : R.breakMin;
    st.t += need; st.pause += need; st.cont = 0;
    emit('Break', need);
  }
  st.idle = 0;

  let rem = minutes;
  while (rem > 0) {
    const step = Math.min(rem, R.breakAfterMin - st.cont, R.restAfterMin - st.daily);
    st.t += step; st.cont += step; st.daily += step; st.drive += step;
    emit('Driving', step, step);
    rem -= step;
    const restDue = st.daily >= R.restAfterMin, breakDue = st.cont >= R.breakAfterMin;
    if (restDue && (rem > 0 || R.restAtArrival === 'eager')) {
      st.t += R.restMin; st.pause += R.restMin; st.daily = 0; st.cont = 0;
      emit('Daily rest', R.restMin);
    } else if (!restDue && breakDue && (rem > 0 || R.breakAtArrival === 'eager')) {
      st.t += R.breakMin; st.pause += R.breakMin; st.cont = 0;
      emit('Break', R.breakMin);
    }
  }
}

/** Stand still for `minutes` (waiting for a window to open, or service). */
export function standStill(st, minutes) { st.t += minutes; st.idle += minutes; }

/**
 * @param {object} scn   scenario built by buildScenario()
 * @param {Record<string, {action:string, order:string}[]>} plan  submission body
 * @returns {{validation:{is_valid:boolean, violations:object[]}, metrics:object, breakdown:object, score:number, exact:object}}
 */
export function simulatePlan(scn, plan, R = DEFAULT_RULES) {
  const violations = [];
  const violate = (rule, truck, order, message) => violations.push({ rule, truck, order, message });

  // The server keeps two separate notions, and so do we:
  //   assignedTo - validation: an order belongs to the first truck whose plan mentions it;
  //   loadedBy   - simulation: an order is gone once some truck has physically picked it up.
  // They differ when a pickup is rejected for capacity: the order stays "assigned" to that
  // truck for the validator, but another truck can still load it in the simulation.
  const assignedTo = new Map();
  const loadedBy = new Map();
  const orderState = new Map();       // order id -> { index, truck, latePickup, lateDelivery, delivered, wrongType }
  const truckResults = [];

  for (const [truckId, rawStops] of Object.entries(plan ?? {})) {
    const k = scn.truckIndex.get(truckId);
    if (k === undefined) {
      violate('unknown_truck', truckId, null, `Truck '${truckId}' does not exist.`);
      continue;
    }
    const truck = scn.trucks[k];
    const stops = Array.isArray(rawStops) ? rawStops : [];
    const st = newClock();
    let city = scn.tStart[k];
    let load = 0, maxLoad = 0, onBoard = 0;
    let km = 0, loadedKm = 0, loadKm = 0; // loadKm = sum(load * km) for utilization
    const route = [truck.start_city];
    const schedule = [];
    const mine = new Map();           // order id -> 'picked' | 'delivered' on THIS truck

    for (const stop of stops) {
      const action = stop?.action, orderId = stop?.order;
      if (action !== 'pickup' && action !== 'delivery') {
        violate('unknown_action', truckId, orderId ?? null, `Unknown action '${action}'. Use 'pickup' or 'delivery'.`);
        continue;
      }
      const i = scn.orderIndex.get(orderId);
      if (i === undefined) {
        violate('unknown_order', truckId, orderId ?? null, `Order '${orderId}' does not exist.`);
        continue;
      }
      const order = scn.orders[i];

      const owner = assignedTo.get(orderId);
      if (owner === undefined) assignedTo.set(orderId, truckId);
      const foreign = owner !== undefined && owner !== truckId;
      if (foreign) {
        violate('order_assigned_multiple_times', truckId, orderId,
          `Order '${orderId}' is already assigned to truck '${owner}'.`);
      }

      if (action === 'pickup') {
        if (mine.has(orderId)) {
          if (!foreign) violate('duplicate_pickup', truckId, orderId, `Order '${orderId}' picked up more than once.`);
          continue;
        }
        if (loadedBy.has(orderId)) continue;              // physically taken by another truck
        if (load + order.weight_kg > truck.capacity_kg) {
          if (!foreign) violate('capacity_exceeded', truckId, orderId,
            `Load ${load + order.weight_kg} kg would exceed capacity ${truck.capacity_kg} kg when picking up '${orderId}'. Pickup rejected.`);
          mine.set(orderId, 'rejected');
          continue;
        }
      } else {
        const state = mine.get(orderId);
        if (state === 'rejected') continue;               // its pickup was refused: silently ignored
        if (state === 'delivered') {
          if (!foreign) violate('duplicate_delivery', truckId, orderId, `Order '${orderId}' delivered more than once.`);
          continue;
        }
        if (state !== 'picked') {
          if (!foreign) violate('delivery_before_pickup', truckId, orderId, `Order '${orderId}' delivered before pickup.`);
          continue;
        }
      }

      // ---- drive to the stop --------------------------------------------------------
      const target = action === 'pickup' ? scn.oP[i] : scn.oD[i];
      if (target !== city) {
        const legKm = scn.dist[city * scn.nC + target];
        km += legKm; loadKm += load * legKm;
        if (onBoard > 0) loadedKm += legKm;
        advanceDriving(st, scn.drive[city * scn.nC + target], R);
        city = target;
        route.push(scn.cities[target].id);
      }

      // ---- time window ----------------------------------------------------------------
      const win = action === 'pickup' ? order.pickup_window : order.delivery_window;
      const arrival = st.t;
      let wait = 0, late = 0;
      if (win) {
        if (arrival < win.from) wait = win.from - arrival;
        else if (arrival > win.to) late = arrival - win.to;
      }
      standStill(st, wait);
      standStill(st, R.serviceMin);
      schedule.push({
        action, order: orderId, city: scn.cities[target].id,
        arrival_min: arrival, wait_min: wait, late_min: late, departure_min: st.t,
      });

      // ---- load bookkeeping -----------------------------------------------------------
      if (action === 'pickup') {
        loadedBy.set(orderId, truckId);
        mine.set(orderId, 'picked');
        load += order.weight_kg; onBoard++;
        if (load > maxLoad) maxLoad = load;
        const wrongType = order.required_truck_type !== null && order.required_truck_type !== undefined
          && order.required_truck_type !== truck.type;
        if (wrongType && !foreign) {
          violate('truck_type_mismatch', truckId, orderId,
            `Order '${orderId}' requires '${order.required_truck_type}' truck, got '${truck.type}'.`);
        }
        orderState.set(orderId, { index: i, truck: truckId, latePickup: late, lateDelivery: 0, delivered: false, wrongType });
      } else {
        mine.set(orderId, 'delivered');
        load -= order.weight_kg; onBoard--;
        const os = orderState.get(orderId);
        os.delivered = true; os.lateDelivery = late;
      }
    }

    for (const [orderId, state] of mine)
      if (state === 'picked')
        violate('pickup_without_delivery', truckId, orderId, `Order '${orderId}' picked up but never delivered.`);

    truckResults.push({
      k, truck: truckId, route, schedule, km, loadedKm, loadKm, maxLoad,
      finish: schedule.length ? st.t : 0, drive: st.drive, pause: st.pause,
    });
  }

  // ---- order outcomes ---------------------------------------------------------------------
  let ordersFulfilled = 0, valueFulfilled = 0, valueLost = 0;
  let ordersLate = 0, ordersTooLate = 0, totalLateMin = 0, penalizedLateMin = 0;
  const outcomes = new Map();
  for (const [orderId, os] of orderState) {
    if (!os.delivered) { outcomes.set(orderId, { status: 'not_delivered', truck: os.truck }); continue; }
    if (os.wrongType) { outcomes.set(orderId, { status: 'wrong_type', truck: os.truck }); continue; }
    const value = scn.oVal[os.index];
    const lp = os.latePickup, ld = os.lateDelivery;
    totalLateMin += lp + ld;
    let factor;
    if (R.lateCombine === 'product') factor = lateFactor(lp, R) * lateFactor(ld, R);
    else factor = lateFactor(R.lateCombine === 'sum' ? lp + ld : Math.max(lp, ld), R);
    const tooLate = lp > R.maxLateMin || ld > R.maxLateMin || factor <= 0;
    if (lp + ld > 0) ordersLate++;        // the server counts too-late orders as late as well
    if (tooLate) {
      ordersTooLate++;
      outcomes.set(orderId, { status: 'too_late', truck: os.truck, latePickup: lp, lateDelivery: ld, factor: 0 });
      continue;
    }
    ordersFulfilled++;
    valueFulfilled += value * factor;
    if (lp + ld > 0) {
      valueLost += value * (1 - factor);
      penalizedLateMin += lp + ld;        // reported as the plain sum, although the value uses the worse stop
    }
    outcomes.set(orderId, {
      status: lp + ld > 0 ? 'late' : 'on_time', truck: os.truck, latePickup: lp, lateDelivery: ld, factor,
    });
  }

  // ---- metrics ----------------------------------------------------------------------------
  let totalKm = 0, loadedKm = 0, totalCost = 0, totalCo2 = 0, loadKmFrac = 0;
  const trucks = truckResults.map((r) => {
    const cost = r.km * scn.tCost[r.k], co2 = r.km * scn.tCo2[r.k];
    totalKm += r.km; loadedKm += r.loadedKm; totalCost += cost; totalCo2 += co2;
    loadKmFrac += r.loadKm / scn.tCap[r.k];
    return {
      truck: r.truck, route: r.route,
      total_km: r.km, loaded_km: r.loadedKm, empty_km: r.km - r.loadedKm,
      cost: round(cost, 2), co2: round(co2, 2),
      max_load_kg: r.maxLoad,
      utilization: r.km > 0 ? round(r.loadKm / scn.tCap[r.k] / r.km, 4) : 0,
      finish_min: r.finish, driving_min: r.drive, break_and_rest_min: r.pause,
      schedule: r.schedule,
    };
  });

  const metrics = {
    total_km: totalKm, loaded_km: loadedKm, empty_km: totalKm - loadedKm,
    total_cost: round(totalCost, 2), total_co2: round(totalCo2, 2),
    orders_fulfilled: ordersFulfilled, orders_total: scn.nO,
    value_fulfilled: round(valueFulfilled, 4), value_lost_to_lateness: round(valueLost, 4),
    value_total: scn.valueTotal,
    truck_utilization: totalKm > 0 ? round(loadKmFrac / totalKm, 4) : 0,
    orders_late: ordersLate, orders_too_late: ordersTooLate,
    total_late_min: totalLateMin, penalized_late_min: penalizedLateMin,
    trucks,
  };

  // ---- score (section 9) ------------------------------------------------------------------
  const exact = scoreFromTotals(scn, {
    valueFulfilled, ordersFulfilled, totalKm, loadedKm, totalCost, totalCo2, violations: violations.length,
  }, R);
  const lateShare = scn.valueTotal > 0 ? (100 * valueLost) / scn.valueTotal : 0;
  const breakdown = {
    fulfillment: round(exact.fulfillment, 2),
    cost_efficiency: round(exact.costEff, 2),
    loaded_ratio: round(exact.loadedRatio, 2),
    co2_efficiency: round(exact.co2Eff, 2),
    penalty: violations.length * R.violationPenalty,
    late_penalty: round(10 * R.wFulfillment * lateShare, 2),
  };

  return {
    validation: { is_valid: violations.length === 0, violations },
    metrics, breakdown, score: round(exact.score, 2), exact, outcomes,
  };
}

/**
 * The scoring formula of section 9, on raw totals. Shared by the reference simulator and
 * the solver so that both optimise and report the very same number.
 */
export function scoreFromTotals(scn, tot, R = DEFAULT_RULES) {
  const fulfillment = scn.valueTotal > 0 ? (100 * tot.valueFulfilled) / scn.valueTotal : 0;
  const referenceKm = scn.nO > 0 ? (scn.refKmAll * tot.ordersFulfilled) / scn.nO : 0;
  const referenceCost = referenceKm * scn.minCost;
  const referenceCo2 = referenceKm * scn.minCo2;
  const costEff = tot.totalCost > 0 ? 100 * Math.min(1, referenceCost / tot.totalCost) : 0;
  const co2Eff = tot.totalCo2 > 0 ? 100 * Math.min(1, referenceCo2 / tot.totalCo2) : 0;
  const loadedRatio = tot.totalKm > 0 ? (100 * tot.loadedKm) / tot.totalKm : 0;
  const score = 10 * (R.wFulfillment * fulfillment + R.wCost * costEff + R.wLoaded * loadedRatio + R.wCo2 * co2Eff)
    - R.violationPenalty * (tot.violations ?? 0);
  return { fulfillment, costEff, loadedRatio, co2Eff, referenceKm, referenceCost, referenceCo2, score };
}

export { TRUCK_TYPES };
