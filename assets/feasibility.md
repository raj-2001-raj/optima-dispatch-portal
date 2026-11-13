# Why these snapshots cannot all score 1000

This analysis uses the supplied scenario data and challenge rules. It does not change the scoring formula, deadlines, capacities, truck types, or order definitions. Run it on another snapshot to obtain new bounds:

```sh
npm run analyze -- medium --plan out/solutions/scenario_middle.plan.json
npm run analyze -- big --plan out/solutions/scenario_big.plan.json
```

## Medium: all 50 orders, but unavoidable empty driving

Order **O014** requires a refrigerated truck, weighs **6,400 kg**, and must be picked up at **C024** and delivered at **C066** within its windows. Only **T02**, starting at **C048** with **8,000 kg** capacity, can reach both windows—even allowing the 60-minute lateness allowance.

The compatible orders starting at T02's depot are O015 (2,300 kg) and O032 (5,200 kg). Neither fits alongside O014. Delivering either first makes O014's delivery too late: the added driving crosses the daily-rest threshold. Enumerating every possible first order with optimistic travel and service assumptions leaves O014 itself as the only possible first pickup. T02 therefore must drive the initial **284 km empty**.

All 50 orders can be fulfilled on time; the saved plan demonstrates that. A loaded ratio of 100% cannot coexist with full fulfillment. Even allowing ideal truck economics, the score is bounded above by **997.762840…**, so 1000 is impossible.

## Big: maximum fulfillment is 115 of 120

Two independent bottlenecks suffice to explain the five unavoidable omissions:

| Orders | Trucks that can reach their windows | Maximum simultaneous fulfillment |
| --- | --- | ---: |
| O002, O015, O020, O029, O068, O118 | T03 / T13, with capacity and type restrictions | 3 of 6 |
| O023, O047, O108 | T12 only | 1 of 3 |

Within the first group, T13 can serve at most one order and T03 at most two. In the second group, every pair conflicts even under optimistic timing. Thus at least three plus two orders must be omitted. Other orders cannot remove these conflicts: the relaxation already permits free transit stops and voluntary driver pauses while omitting other orders' service and capacity demands.

The saved plan fulfills **115 orders with no violations and no late orders**, matching the upper bound. This establishes optimal **order count** for the snapshot. It does not establish the globally optimal route score.

The maximum fulfilled value is **137 of 145**. Achieving that value requires T03 and T13 to work; T03 must depart empty for at least 264 km, and serving O068 requires at least 265 initial empty km on T13. The resulting combined score upper bound is **971.917491…**. The saved search result is close to this bound, while 1000 is unattainable.

## How the certificates are computed

1. Compute shortest paths over the supplied driving-time and kilometre matrices. This allows optimistic detours and avoids assuming rounded distances obey the triangle inequality.
2. Bound elapsed time by driving time plus the minimum aggregate daily rests and driving breaks. Omit service time in the pairwise relaxation; omitted work can only make the bound more optimistic.
3. For borderline single-order cases, run a clock-state shortest-path search. It allows free transit through any city and voluntary breaks/rests, and includes only the target order's mandatory pickup service. This rejects, for example, assigning big's O002 to T02: even the permissive clock search cannot meet its delivery cutoff. If a state limit is reached, return unknown and retain the option.
4. Enumerate all six precedence-valid pickup/delivery sequences for each pair of timed orders and each eligible truck, rejecting a pair only if every optimistic sequence fails.
5. Solve the relaxed assignment problem by branch-and-bound, once for order count and once for fulfilled value. If the node budget is exhausted, report a conservative trivial upper bound rather than the incumbent as a proof.
6. Identify required orders/trucks for maximum value and their minimum initial empty distance. Bound cost and CO₂ by the cheapest/cleanest fleet rates, and maximize the relaxed scoring terms over total distance. Consider omitted-order alternatives separately so the bound also covers partial plans.

Tests compare these exclusions against fulfilled orders and pairs from hundreds of independently simulated random plans, exercise interrupted proof searches, and check the expected certificates on the bundled snapshots. The model uses the supplied 70 km/h, 4.5-hour break, 9-hour daily-driving, and 11-hour rest rules. The voluntary-rest relaxation is permissive even if idle daily-rest credit differs on the server.

## What changed in the optimizer

- Default plan ranking prioritizes fulfilled order count, then actual challenge score. Search bonuses never alter the reported score.
- Time-window construction reserves scarce trucks before inserting flexible orders.
- Proven infeasible truck/order combinations are filtered before expensive insertion search.
- A targeted removal operator frees the truck needed by an unassigned order and reinserts that order first.
- Exhaustive insertion and single-order ejection/reinsertion recover orders that heuristic insertion filters may miss.
- Seeds share the retained best plan and explore different cost/CO₂ preferences.
- Artifacts and the report include the computed bounds and the conflicting orders behind each omission.

Higher challenge scores do not always mean lower absolute distance or emissions: cost and CO₂ efficiency stop improving once they reach 100%, while longer loaded routes can dilute unavoidable empty kilometres. The comparison artifact in `out/improvement/comparison.json` reports absolute metrics alongside points, and the previous plans remain in `out/improvement/baseline/`.
