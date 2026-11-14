import { advanceDriving, newClock, standStill } from '../core/simulator.mjs?v=0b59465374724ba7';
import { DEFAULT_RULES as R } from '../core/rules.mjs?v=0b59465374724ba7';

class Heap {
  items = [];
  push(x) {
    const a = this.items; let i = a.length; a.push(x);
    while (i && a[(i - 1) >> 1].t > x.t) { a[i] = a[(i - 1) >> 1]; i = (i - 1) >> 1; }
    a[i] = x;
  }
  pop() {
    const a = this.items, head = a[0], last = a.pop();
    if (a.length) {
      let i = 0;
      while (2 * i + 1 < a.length) {
        let j = 2 * i + 1;
        if (j + 1 < a.length && a[j + 1].t < a[j].t) j++;
        if (a[j].t >= last.t) break;
        a[i] = a[j]; i = j;
      }
      a[i] = last;
    }
    return head;
  }
}

/** An optimistic single-order clock search. It permits arbitrary transit through cities
 * without service, plus voluntary breaks/rests at any city. The only compulsory service
 * is this order's pickup. Other orders' services/windows can only add idle time, whose
 * useful clock resets are already allowed here. If this relaxation cannot arrive by the
 * deadline, no real route can. A state limit returns null (unknown), never false.
 */
export function clockReachable(s, shortestDrive, k, o, { maxStates = 20000 } = {}) {
  const P = s.oP[o], D = s.oD[o], n = s.nC;
  const limitP = s.oPT[o] < 0 ? Infinity : s.oPT[o] + R.maxLateMin;
  const limitD = s.oDT[o] < 0 ? Infinity : s.oDT[o] + R.maxLateMin;
  if (!Number.isFinite(limitP) && !Number.isFinite(limitD)) return true;
  const visited = new Map(), heap = new Heap();
  let accepted = 0, found = false;
  const enqueue = input => {
    const x = { ...input };
    if (!x.picked && x.city === P) {
      if (x.t > limitP) return;
      if (!Number.isFinite(limitD)) { found = true; return; }
      standStill(x, Math.max(0, s.oPF[o] - x.t) + R.serviceMin);
      x.picked = true;
    }
    if (x.picked && x.city === D) { if (x.t <= limitD) found = true; return; }
    const toPickup = x.picked ? 0 : shortestDrive[x.city * n + P];
    const toDelivery = x.picked ? shortestDrive[x.city * n + D] : toPickup + shortestDrive[P * n + D];
    if (!x.picked && x.t + toPickup > limitP) return;
    if (x.t + toDelivery > limitD) return;
    // Aggregate lower bound, including travel already performed, prunes long detours.
    const total = x.drive + (Number.isFinite(limitD) ? toDelivery : toPickup);
    const rests = Math.max(0, Math.ceil(total / R.restAfterMin) - 1);
    const breaks = Math.max(0, Math.ceil(total / R.breakAfterMin) - 1) - rests;
    if (total + rests * R.restMin + breaks * R.breakMin > (Number.isFinite(limitD) ? limitD : limitP)) return;
    x.idle = Math.min(x.idle, R.restMin);
    const key = `${x.city}/${+x.picked}/${x.cont}/${x.daily}/${x.idle}`;
    if ((visited.get(key) ?? Infinity) <= x.t) return;
    visited.set(key, x.t); heap.push({ ...x, key });
  };
  enqueue({ ...newClock(), city: s.tStart[k], picked: false });
  while (heap.items.length && !found) {
    if (++accepted > maxStates) return null;
    const cur = heap.pop();
    if (cur.t !== visited.get(cur.key)) continue;
    for (const pause of [R.breakMin, R.restMin]) if (cur.idle < pause) {
      const next = { ...cur }; standStill(next, pause - cur.idle); enqueue(next);
    }
    for (let city = 0; city < n; city++) if (city !== cur.city) {
      const next = { ...cur, city };
      advanceDriving(next, s.drive[cur.city * n + city]);
      enqueue(next);
    }
  }
  return found;
}

/** Cheap witness: a direct legal route proves reachability without a graph search. */
export function directReachable(s, k, o) {
  const clock = newClock();
  advanceDriving(clock, s.drive[s.tStart[k] * s.nC + s.oP[o]]);
  if (s.oPF[o] >= 0 && clock.t > s.oPT[o] + R.maxLateMin) return false;
  standStill(clock, Math.max(0, s.oPF[o] - clock.t) + R.serviceMin);
  advanceDriving(clock, s.drive[s.oP[o] * s.nC + s.oD[o]]);
  return s.oDF[o] < 0 || clock.t <= s.oDT[o] + R.maxLateMin;
}
