/**
 * Turns the raw API payloads (cities, trucks, orders, distance matrix) into one compact,
 * index-based Scenario. Everything downstream (simulator, solver, dashboard) works on
 * integer indices and typed arrays, which keeps the hot loops allocation-free.
 */
import { driveMinutes } from './rules.mjs?v=4ed9f685a193fe36';

export const TRUCK_TYPES = ['standard', 'refrigerated', 'hazmat'];
export const NO_WINDOW = -1;

/**
 * @param {{id:string, cities:object[], trucks:object[], orders:object[], matrix:object, fetchedAt?:string}} raw
 */
export function buildScenario(raw) {
  const { id, cities, trucks, orders, matrix } = raw;
  for (const [name, list] of Object.entries({ cities, trucks, orders })) {
    if (!Array.isArray(list) || !list.length) throw new Error(`${name} must be a nonempty array`);
    if (list.some(x => !x || typeof x.id !== 'string') || new Set(list.map(x => x.id)).size !== list.length) throw new Error(`${name} must have unique string IDs`);
  }
  if (!matrix || typeof matrix !== 'object') throw new Error('distance matrix is missing');
  for (const c of cities) if (!Number.isFinite(c.latitude) || Math.abs(c.latitude) >= 90 || !Number.isFinite(c.longitude) || Math.abs(c.longitude) > 180) throw new Error(`invalid coordinates for city ${c.id}`);
  for (const t of trucks) if (!Number.isSafeInteger(t.capacity_kg) || t.capacity_kg <= 0 || !Number.isFinite(t.cost_per_km) || t.cost_per_km <= 0 || !Number.isFinite(t.co2_per_km) || t.co2_per_km <= 0) throw new Error(`invalid capacity, cost or CO2 for truck ${t.id}`);
  for (const o of orders) {
    if (!Number.isSafeInteger(o.weight_kg) || o.weight_kg <= 0 || (o.value !== undefined && (!Number.isFinite(o.value) || o.value <= 0))) throw new Error(`invalid weight or value for order ${o.id}`);
    for (const win of [o.pickup_window, o.delivery_window]) if (win && (!Number.isSafeInteger(win.from) || !Number.isSafeInteger(win.to) || win.from < 0 || win.to < win.from)) throw new Error(`invalid time window for order ${o.id}`);
  }
  const nC = cities.length;
  const cityIndex = new Map(cities.map((c, i) => [c.id, i]));

  const dist = new Int32Array(nC * nC);
  const drive = new Int32Array(nC * nC);
  for (let i = 0; i < nC; i++) {
    const row = matrix[cities[i].id];
    if (!row) throw new Error(`distance matrix has no row for city ${cities[i].id}`);
    for (let j = 0; j < nC; j++) {
      const km = row[cities[j].id];
      if (!Number.isSafeInteger(km) || km < 0 || km > 2147483647) throw new Error(`distance ${cities[i].id}->${cities[j].id} missing or invalid`);
      dist[i * nC + j] = km;
      drive[i * nC + j] = driveMinutes(km);
    }
  }

  const typeIndex = (t) => {
    if (t === null || t === undefined) return -1;
    const k = TRUCK_TYPES.indexOf(t);
    if (k < 0) throw new Error(`unknown truck type "${t}"`);
    return k;
  };
  const cityOf = (cid, what) => {
    const k = cityIndex.get(cid);
    if (k === undefined) throw new Error(`${what} refers to unknown city ${cid}`);
    return k;
  };

  const nT = trucks.length;
  const tStart = new Int32Array(nT), tCap = new Int32Array(nT), tType = new Int8Array(nT);
  const tCost = new Float64Array(nT), tCo2 = new Float64Array(nT);
  trucks.forEach((t, k) => {
    tStart[k] = cityOf(t.start_city, `truck ${t.id}`);
    tCap[k] = t.capacity_kg;
    tType[k] = typeIndex(t.type);
    tCost[k] = t.cost_per_km;
    tCo2[k] = t.co2_per_km;
  });

  const nO = orders.length;
  const oP = new Int32Array(nO), oD = new Int32Array(nO), oW = new Int32Array(nO);
  const oReq = new Int8Array(nO), oVal = new Float64Array(nO), oDirect = new Int32Array(nO);
  const oPF = new Int32Array(nO), oPT = new Int32Array(nO), oDF = new Int32Array(nO), oDT = new Int32Array(nO);
  let refKmAll = 0, valueTotal = 0;
  orders.forEach((o, i) => {
    oP[i] = cityOf(o.pickup_city, `order ${o.id}`);
    oD[i] = cityOf(o.delivery_city, `order ${o.id}`);
    oW[i] = o.weight_kg;
    oReq[i] = typeIndex(o.required_truck_type);
    // `value` is returned by the API; fall back to the documented formula if it is absent.
    const hasWin = !!(o.pickup_window || o.delivery_window);
    oVal[i] = Number.isFinite(o.value) ? o.value : (oReq[i] >= 1 ? 1.5 : 1.0) + (hasWin ? 0.5 : 0);
    oPF[i] = o.pickup_window ? o.pickup_window.from : NO_WINDOW;
    oPT[i] = o.pickup_window ? o.pickup_window.to : NO_WINDOW;
    oDF[i] = o.delivery_window ? o.delivery_window.from : NO_WINDOW;
    oDT[i] = o.delivery_window ? o.delivery_window.to : NO_WINDOW;
    oDirect[i] = dist[oP[i] * nC + oD[i]];
    refKmAll += oDirect[i];
    valueTotal += oVal[i];
  });
  if (refKmAll <= 0) throw new Error('Scenario must contain a positive direct order distance');

  // compat[k * nO + i] = 1 when truck k may legally carry order i on its own
  const compat = new Uint8Array(nT * nO);
  for (let k = 0; k < nT; k++)
    for (let i = 0; i < nO; i++)
      compat[k * nO + i] = (oReq[i] < 0 || oReq[i] === tType[k]) && oW[i] <= tCap[k] ? 1 : 0;

  let minCost = Infinity, minCo2 = Infinity;
  for (let k = 0; k < nT; k++) { minCost = Math.min(minCost, tCost[k]); minCo2 = Math.min(minCo2, tCo2[k]); }

  return {
    id, fetchedAt: raw.fetchedAt ?? null,
    cities, trucks, orders, matrix,
    nC, nT, nO, cityIndex,
    truckIndex: new Map(trucks.map((t, k) => [t.id, k])),
    orderIndex: new Map(orders.map((o, i) => [o.id, i])),
    dist, drive,
    tStart, tCap, tType, tCost, tCo2,
    oP, oD, oW, oReq, oVal, oDirect, oPF, oPT, oDF, oDT,
    compat, refKmAll, valueTotal, minCost, minCo2,
  };
}

/** A short fingerprint of the data, used to notice when the server regenerated the scenarios. */
export function scenarioFingerprint(raw) {
  let h = 2166136261 >>> 0;
  const s = JSON.stringify([raw.cities, raw.trucks, raw.orders, raw.matrix]);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
