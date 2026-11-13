/**
 * Rules of the Logistics Grand Prix, in one place.
 *
 * The numeric constants come straight from the challenge document (sections 8.1 and 9).
 * The four "behaviour" switches at the bottom are things the document leaves open; each one
 * was checked against recorded API responses (see docs/CALIBRATION.md and `gp calibrate`).
 * Idle daily rest remains an unobserved assumption. Explicit switches mean that if the organizers change
 * the server, re-calibration is a config change, not a rewrite.
 */
export const DEFAULT_RULES = Object.freeze({
  // ---- time model (section 8.1) -------------------------------------------------------
  speedKmh: 70,              // driving_min = ceil(km * 60 / 70), rounded per leg
  serviceMin: 30,            // every pickup and every delivery stop
  breakAfterMin: 270,        // 4.5 h of driving since the last break ...
  breakMin: 45,              // ... forces a 45 min break
  restAfterMin: 540,         // 9 h of driving since the last daily rest ...
  restMin: 660,              // ... forces an 11 h rest (which also resets the break counter)
  pauseAsBreakMin: 45,       // "waiting / service >= 45 min counts as a break"
  maxLateMin: 60,            // later than this => order not fulfilled
  lateLossAtMax: 0.5,        // value kept falls linearly from 100% to 50% at maxLateMin

  // ---- score (section 9) --------------------------------------------------------------
  wFulfillment: 0.50,
  wCost: 0.20,
  wLoaded: 0.15,
  wCo2: 0.15,
  violationPenalty: 20,

  // ---- behaviours fixed by calibration -------------------------------------------------
  // The server keeps track of how long a truck has been standing still ("idle": waiting and
  // service, summed over consecutive stops in the same city). The switches below describe
  // how that idle time interacts with the driving limits.
  /** Idle time >= pauseAsBreakMin resets the break counter. */
  idleBreak: true,
  /** Assumption: idle time >= restMin also resets the daily driving counter (not isolated by fixtures). */
  idleRest: true,
  /** A break that falls due exactly on arrival: 'credit' = taken at the stop, idle time counts
   *  towards it; 'full' = a full break after the stop; 'eager' = taken before arriving. */
  breakAtArrival: 'credit',
  /** Same question for the daily rest. */
  restAtArrival: 'credit',
  /** How pickup lateness and delivery lateness of one order combine. */
  lateCombine: 'max',        // 'max' | 'sum' | 'product'
});

/** Exact integer version of ceil(km * 60 / speed) for speed = 70: no floating point involved. */
export function driveMinutes(km, speedKmh = 70) {
  if (km <= 0) return 0;
  if (speedKmh === 70) return Math.floor((km * 6 + 6) / 7);
  return Math.ceil((km * 60) / speedKmh - 1e-9);
}

/** Fraction of an order's value that survives `lateMin` minutes of lateness. */
export function lateFactor(lateMin, rules = DEFAULT_RULES) {
  if (lateMin <= 0) return 1;
  if (lateMin > rules.maxLateMin) return 0;
  return 1 - (rules.lateLossAtMax * lateMin) / rules.maxLateMin;
}
