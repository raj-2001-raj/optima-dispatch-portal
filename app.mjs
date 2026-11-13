import { buildScenario } from './engine/core/scenario.mjs';
import { simulatePlan } from './engine/core/simulator.mjs';
import { extractPlan } from './engine/core/plan.mjs';
import { routeModel, truckAt, deliveredAt, clockLabel } from './model.mjs';

const $ = id => document.getElementById(id);
const esc = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n, d = 0) => Number(n).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
const colour = i => ['#cfec96', '#8abfe0', '#dfa6cc', '#e8bf82', '#8bd0ad', '#c5b5f0', '#e6a8a3'][i % 7];
const pct = n => num(n * 100, 1) + '%';
let data, geo, selected = 0, mode = 'verified', selectedTruck = 'all', routes = [], sim, scn, cityById;
let playing = false, minute = 0, maxMinute = 1, projection, zoom = 1, previousFrame = 0;
let pan = [0, 0], following = false, showRoutes = true, showLabels = true, draggedUntil = 0;
let worker, job, elapsedTimer, toastTimer, tourIndex = 0;
const results = new Map(), cache = new Map();
function current() { return data.scenarios[selected]; }
function notify(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 5500); }
function download(value, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = filename; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function activePlan() { return mode === 'sample' ? current().samplePlan : mode === 'live' ? results.get(current().id).plan : current().plan; }
function setScenario(index, nextMode = 'verified') {
  selected = index; mode = nextMode; selectedTruck = 'all'; playing = false; minute = 0; zoom = 1; pan = [0, 0]; following = false;
  if (!worker) $('lab-scenario').value = current().id;
  render();
}
function render() {
  const item = current();
  scn = buildScenario(item.raw); cityById = new Map(item.raw.cities.map(c => [c.id, c]));
  const plan = activePlan(), key = item.id + '/' + mode;
  if (mode === 'live') sim = simulatePlan(scn, plan);
  else { if (!cache.has(key)) cache.set(key, simulatePlan(scn, plan)); sim = cache.get(key); }
  routes = routeModel(item.raw, sim); maxMinute = Math.max(1, ...routes.map(t => t.finish_min));
  $('scenarios').innerHTML = data.scenarios.map((s, i) => `<button data-scenario="${i}" aria-pressed="${i === selected}">${s.name}<span>${s.raw.orders.length} orders</span></button>`).join('');
  $('network-size').textContent = `${item.raw.cities.length} cities / ${item.raw.trucks.length} trucks`;
  $('plan-modes').querySelectorAll('button').forEach(b => { b.setAttribute('aria-pressed', String(b.dataset.mode === mode)); b.disabled = b.dataset.mode === 'live' && !results.has(item.id); });
  const m = sim.metrics, verified = mode === 'verified';
  const badge = `<span class="verified-badge">${verified ? '✓ SERVER VERIFIED' : 'LOCAL SIMULATION'}</span>`;
  const stats = [
    ['Challenge score', `${num(sim.score, 2)} <small>/ 1,000</small>`, verified ? 'Official challenge API response' : mode === 'sample' ? 'Organizers’ example · simulated locally' : 'New plan · not submitted to server', badge],
    ['Orders fulfilled', `${m.orders_fulfilled}<small> / ${m.orders_total}</small>`, `${m.orders_late} late · ${m.orders_total - m.orders_fulfilled} unfulfilled`, ''],
    ['Kilometres carrying cargo', `${num(m.total_km ? 100 * m.loaded_km / m.total_km : 0, 1)}<small>%</small>`, `${num(m.empty_km)} empty / ${num(m.total_km)} total km`, ''],
    ['Transport cost', `€${num(m.total_cost)}<small class="unit"></small>`, `${num(m.total_co2)} kg CO₂ · ${sim.validation.violations.length} violations`, '']
  ];
  $('scoreboard').innerHTML = stats.map(([label, value, note, tag]) => `<div class="metric"><div class="metric-label">${label} ${tag}</div><div class="metric-value">${value}</div><div class="metric-note ${label === 'Orders fulfilled' && !m.orders_late ? 'positive' : ''}">${esc(note)}</div></div>`).join('');
  $('map-title').textContent = `${item.name} / ${item.raw.cities.length} cities. One connected plan.`;
  $('map-caption').textContent = verified ? 'Server-verified plan · schedule replay' : mode === 'sample' ? 'Sample baseline · schedule replay' : 'Local result · schedule replay';
  $('import-plan').closest('.import-panel').querySelector('p').textContent = `Import a plan for ${item.name} (${item.id}). It will be validated and scored locally.`;
  renderMap(); renderFleet(); renderInspector(); renderScores(); renderOrders(); renderReplay();
}
function pointAt(leg, t) {
  const u = 1 - t;
  return [u * u * leg.a[0] + 2 * u * t * leg.c[0] + t * t * leg.b[0],
    u * u * leg.a[1] + 2 * u * t * leg.c[1] + t * t * leg.b[1]];
}
function legGeometry(stop, routeIndex) {
  const a = cityById.get(stop.from), b = cityById.get(stop.city);
  const start = projection(a.longitude, a.latitude), end = projection(b.longitude, b.latitude);
  const dx = end[0] - start[0], dy = end[1] - start[1], length = Math.hypot(dx, dy);
  const bend = Math.min(24, length * .1) * (routeIndex % 2 ? -1 : 1);
  const c = [(start[0] + end[0]) / 2 - dy / (length || 1) * bend, (start[1] + end[1]) / 2 + dx / (length || 1) * bend];
  return { a: start, b: end, c, d: `M${start}Q${c} ${end}` };
}
function renderMap() {
  const cities = current().raw.cities;
  const merc = (lon, lat) => [lon, -Math.log(Math.tan(Math.PI / 4 + Math.max(-80, Math.min(80, lat)) * Math.PI / 360)) * 180 / Math.PI];
  const points = cities.map(c => merc(c.longitude, c.latitude));
  const minX = Math.min(...points.map(p => p[0])), maxX = Math.max(...points.map(p => p[0]));
  const minY = Math.min(...points.map(p => p[1])), maxY = Math.max(...points.map(p => p[1]));
  const scale = Math.min(760 / Math.max(5, maxX - minX), 390 / Math.max(5, maxY - minY));
  projection = (lon, lat) => { const [x, y] = merc(lon, lat); return [500 + (x - (minX + maxX) / 2) * scale, 290 + (y - (minY + maxY) / 2) * scale]; };
  const polygon = rings => rings.map(ring => ring.map((p, i) => { const [x, y] = projection(...p); return `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`; }).join('') + 'Z').join('');
  $('countries').innerHTML = geo.features.map(f => `<path class="country" d="${f.geometry.type === 'Polygon' ? polygon(f.geometry.coordinates) : f.geometry.coordinates.map(polygon).join('')}"><title>${esc(f.properties.name)}</title></path>`).join('');
  $('country-labels').innerHTML = geo.features.filter(f => f.properties.label).map(f => {
    const [x, y] = projection(...f.properties.label);
    return `<text x="${x}" y="${y}" class="country-label">${esc(f.properties.name)}</text>`;
  }).join('');
  const chosen = routes.find(r => r.id === selectedTruck), visited = new Set(chosen?.stops.map(s => s.city) ?? []);
  if (chosen) visited.add(chosen.start_city);
  $('route-lines').innerHTML = routes.map(r => {
    const k = current().raw.trucks.findIndex(t => t.id === r.id);
    r.mapLegs = r.stops.map(stop => legGeometry(stop, k));
    return r.stops.map((stop, i) => stop.from === stop.city ? '' : `<path data-truck="${esc(r.id)}" data-leg="${i}" class="route-line ${stop.loadBefore ? '' : 'empty'} ${chosen ? (r === chosen ? 'selected-route' : 'dim') : ''}" stroke="${colour(k)}" d="${r.mapLegs[i].d}"><title>${esc(r.id)} · ${esc(cityById.get(stop.from).name)} → ${esc(cityById.get(stop.city).name)} · ${num(current().raw.matrix[stop.from][stop.city])} km · ${stop.loadBefore ? 'loaded' : 'empty'}</title></path>`).join('');
  }).join('');
  $('route-trails').innerHTML = chosen ? chosen.stops.map((stop, i) => `<path class="route-trail ${stop.loadBefore ? '' : 'empty'}" data-trail="${i}" pathLength="1" d="${chosen.mapLegs[i].d}"/>`).join('') : '';
  $('city-points').innerHTML = cities.map(c => {
    const [x, y] = projection(c.longitude, c.latitude), relevant = !chosen || visited.has(c.id);
    return `<g class="city ${relevant ? 'relevant' : 'muted-city'}" transform="translate(${x},${y})"><circle class="city-dot" r="3.5"><title>${esc(c.name)}</title></circle><text class="city-name" x="8" y="-9">${esc(c.name)}</text></g>`;
  }).join('');
  const cityStops = new Map();
  chosen?.stops.forEach((stop, i) => cityStops.set(stop.city, [...(cityStops.get(stop.city) ?? []), i]));
  $('stop-markers').innerHTML = [...cityStops].map(([id, indices]) => {
    const city = cityById.get(id), [x, y] = projection(city.longitude, city.latitude), label = indices.slice(0, 3).map(i => i + 1).join('·') + (indices.length > 3 ? '+' : '');
    return `<g transform="translate(${x},${y})"><g class="stop-pin" data-stop="${indices[0]}" role="button" tabindex="0" aria-label="Jump to stop ${indices[0] + 1}, ${esc(city.name)}"><rect x="-12" y="8" width="${Math.max(24, label.length * 6 + 10)}" height="18" rx="5"/><text x="-6" y="21">${label}</text></g></g>`;
  }).join('');
  $('truck-markers').innerHTML = [...routes].sort((a, b) => Number(a === chosen) - Number(b === chosen)).map(route => `<g data-truck="${esc(route.id)}" role="button" tabindex="0" aria-label="Inspect truck ${esc(route.id)}" class="truck-marker ${chosen && chosen !== route ? 'dim' : ''} ${chosen === route ? 'selected-truck' : ''}" style="--truck-color:${colour(current().raw.trucks.findIndex(t => t.id === route.id))}"><g class="truck-glyph"><circle class="truck-halo" r="24"/><circle class="truck-disc" r="15"/><g class="truck-body"><path d="M-10,-6H3V6H-10ZM4,-5H9L12,-2V5H4Z"/><path d="M7,-3H9L10,-1H7Z" fill="#152b24" stroke="none"/><path d="M-7,-8H-3M-7,8H-3M7,-7H10M7,7H10" class="wheels"/></g><rect class="truck-id-plate" x="-18" y="19" width="36" height="15" rx="4"/><text text-anchor="middle" y="30">${esc(route.id)}</text><text class="truck-state-icon" x="17" y="-13"></text></g><title>${esc(route.id)}</title></g>`).join('');
  $('follow-truck').disabled = !chosen;
  $('truck-hud').hidden = !chosen;
  $('map-hint').hidden = !!chosen;
  applyView();
}
function applyView() {
  $('map-world').setAttribute('transform', `translate(${pan[0]} ${pan[1]}) scale(${zoom})`);
  $('map').style.setProperty('--inverse-zoom', 1 / zoom);
  $('map').classList.toggle('hide-routes', !showRoutes);
  $('map').classList.toggle('hide-labels', !showLabels);
  $('follow-truck').setAttribute('aria-pressed', String(following));
  $('follow-truck').textContent = following ? '◉ Following' : '◎ Follow truck';
  $('zoom-level').textContent = `${Math.round(zoom * 100)}%`;
}
function setZoom(value, anchor = [500, 300]) {
  const next = Math.max(.7, Math.min(6, value)), ratio = next / zoom;
  pan = [anchor[0] - (anchor[0] - pan[0]) * ratio, anchor[1] - (anchor[1] - pan[1]) * ratio];
  zoom = next; applyView();
}
function fitMap() {
  following = false;
  const route = routes.find(r => r.id === selectedTruck);
  if (!route) { zoom = 1; pan = [0, 0]; }
  else {
    const positions = [route.start_city, ...route.stops.map(s => s.city)].map(id => { const c = cityById.get(id); return projection(c.longitude, c.latitude); });
    const xs = positions.map(p => p[0]), ys = positions.map(p => p[1]);
    const x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
    zoom = Math.min(2.5, 700 / Math.max(100, x2 - x1), 340 / Math.max(100, y2 - y1));
    pan = [500 - (x1 + x2) / 2 * zoom, 275 - (y1 + y2) / 2 * zoom];
  }
  applyView();
}
function jumpStop(index) {
  const route = routes.find(r => r.id === selectedTruck), stop = route?.stops[index];
  if (!stop) return;
  minute = stop.arrival_min; playing = false; renderReplay();
}
function stepStop(direction) {
  const route = routes.find(r => r.id === selectedTruck);
  if (!route) return;
  const candidates = route.stops.map((s, i) => ({ time: s.arrival_min, i }));
  const next = direction > 0 ? candidates.find(s => s.time > minute + .01) : candidates.findLast(s => s.time < minute - .01);
  if (next) jumpStop(next.i);
}
function renderFleet() {
  const item = current(), m = sim.metrics;
  $('active-fleet').textContent = `${routes.length} / ${item.raw.trucks.length}`;
  $('truck-select').innerHTML = '<option value="all">All active trucks</option>' + routes.map(r => `<option value="${esc(r.id)}">${esc(r.id)} · ${esc(r.type)}</option>`).join('');
  $('truck-select').value = selectedTruck;
  $('fleet-list').innerHTML = routes.map(r => {
    const c = colour(item.raw.trucks.findIndex(t => t.id === r.id));
    const fulfilled = [...sim.outcomes.values()].filter(o => o.truck === r.id && ['on_time', 'late'].includes(o.status)).length;
    return `<button class="truck-card ${selectedTruck === r.id ? 'selected' : ''}" data-truck="${esc(r.id)}" aria-pressed="${selectedTruck === r.id}"><div class="truck-head"><i class="truck-swatch" style="background:${c}"></i><b>${esc(r.id)}</b><small>${esc(r.type)}</small><span class="truck-orders">${fulfilled} delivered</span></div><div class="truck-journey">${esc(cityById.get(r.start_city).name)} → ${esc(cityById.get(r.stops.at(-1)?.city ?? r.start_city).name)}</div><div class="truck-load"><span style="width:${Math.min(100, r.utilization * 100)}%;background:${c}"></span></div><div class="truck-details"><span>${num(r.total_km)} km</span><span>${pct(r.utilization)} avg. load</span></div></button>`;
  }).join('') || '<p class="fine">This plan has no active trucks.</p>';
}
function selectTruck(id) {
  selectedTruck = id;
  following = false; renderFleet(); renderMap(); fitMap(); renderInspector(); renderReplay();
}
function renderInspector() {
  const r = routes.find(t => t.id === selectedTruck);
  $('inspector').hidden = !r;
  if (!r) return;
  $('inspector-title').textContent = `${r.id} · ${r.type} · ${r.stops.length} stops`;
  $('truck-stats').innerHTML = [`Capacity ${num(r.capacity_kg)} kg`, `Peak load ${num(r.max_load_kg)} kg`, `${num(r.empty_km)} empty km`, `Finish ${clockLabel(r.finish_min)}`].map(x => `<span>${esc(x)}</span>`).join('');
  $('stop-list').innerHTML = r.stops.map((s, i) => {
    const o = current().raw.orders.find(x => x.id === s.order), w = s.action === 'pickup' ? o.pickup_window : o.delivery_window;
    return `<button class="stop-card" data-stop="${i}" aria-label="Jump to stop ${i + 1}, ${esc(cityById.get(s.city).name)}"><div class="stop-top"><i>${String(i + 1).padStart(2, '0')}</i> ${s.action === 'pickup' ? '↑ PICKUP' : '↓ DELIVERY'} ${esc(s.order)}</div><strong>${esc(cityById.get(s.city).name)}</strong><small>Arrive ${clockLabel(s.arrival_min)}</small><small>Depart ${clockLabel(s.departure_min)}</small><small>Load after stop: ${num(s.loadAfter)} / ${num(r.capacity_kg)} kg</small>${w ? `<small class="stop-window">Window ${clockLabel(w.from)} → ${clockLabel(w.to)}<br>${s.late_min} min late · ${s.wait_min} min waiting</small>` : ''}</button>`;
  }).join('');
}
function renderScores() {
  const item = current(), b = sim.breakdown;
  const parts = [['Fulfillment', b.fulfillment, 500], ['Cost efficiency', b.cost_efficiency, 200], ['Loaded distance', b.loaded_ratio, 150], ['CO₂ efficiency', b.co2_efficiency, 150]];
  $('score-breakdown').innerHTML = parts.map(([label, value, max]) => `<div class="score-row"><div><span>${label}</span><b>${num(value * max / 100, 1)} / ${max}</b></div><div class="score-track"><i style="width:${Math.max(0, Math.min(100, value))}%"></i></div></div>`).join('') + (b.penalty ? `<p class="fine">Violation penalty: −${b.penalty} points.</p>` : '');
  const baseline = cache.get(item.id + '/sample') ?? simulatePlan(scn, item.samplePlan); cache.set(item.id + '/sample', baseline);
  const our = sim;
  const comparison = [['Score', num(baseline.score, 2), num(our.score, 2)], ['Delivered', baseline.metrics.orders_fulfilled, our.metrics.orders_fulfilled], ['Distance', num(baseline.metrics.total_km) + ' km', num(our.metrics.total_km) + ' km'], ['Cost', '€' + num(baseline.metrics.total_cost), '€' + num(our.metrics.total_cost)], ['CO₂', num(baseline.metrics.total_co2) + ' kg', num(our.metrics.total_co2) + ' kg']];
  $('comparison').innerHTML = `<div class="comparison-row comparison-head"><span>METRIC</span><span>SAMPLE</span><span>${mode === 'sample' ? 'SAMPLE' : mode === 'live' ? 'LIVE PLAN' : 'OUR PLAN'}</span></div>` + comparison.map(([label, base, next]) => `<div class="comparison-row"><span>${label}</span><span>${base}</span><strong>${next}</strong></div>`).join('');
  const f = item.feasibility;
  if (item.id === 'scenario_small') {
    $('constraint-title').textContent = 'Every order. Every point.';
    $('constraint-copy').innerHTML = '<div class="constraint-number">1,000 <small>/ 1,000 verified</small></div><p>The submitted plan serves all 20 orders, with zero empty kilometres and zero violations. It reaches the challenge’s score ceiling.</p>';
  } else if (item.id === 'scenario_middle') {
    $('constraint-title').textContent = 'The first 284 kilometres.';
    $('constraint-copy').innerHTML = `<div class="constraint-number">284 <small>unavoidable empty km</small></div><p>Timed refrigerated order O014 requires T02 to reposition empty. All 50 orders are served by our verified plan. The optimistic score upper bound is <b>${num(Math.ceil(f.scoreUpperBound * 1000) / 1000, 3)}</b>.</p>`;
  } else if (item.id === 'scenario_big') {
    $('constraint-title').textContent = 'Five orders. A real bottleneck.';
    $('constraint-copy').innerHTML = `<div class="constraint-number">115 <small>/ 120 maximum fulfillment</small></div><p>Two groups compete for scarce trucks with conflicting windows. Our verified plan matches the 115-order bound. Score is bounded above by <b>${num(Math.ceil(f.scoreUpperBound * 1000) / 1000, 3)}</b>; exact score optimality is not proven.</p>`;
  } else {
    $('constraint-title').textContent = 'The hardest network. Still open.';
    $('constraint-copy').innerHTML = '<div class="constraint-number">178 <small>/ 200 server verified</small></div><p>Our submitted plan leaves 22 orders unfulfilled, with no late deliveries or violations. Optimality is not established. Explore alternatives in the lab without spending API attempts.</p>';
  }
}
function renderOrders() {
  const item = current(), q = $('order-search').value.trim().toLowerCase(), filter = $('order-filter').value;
  const orders = item.raw.orders.filter(o => {
    const status = sim.outcomes.get(o.id)?.status ?? 'unassigned';
    return (filter === 'all' || filter === status) && (!q || `${o.id} ${cityById.get(o.pickup_city).name} ${cityById.get(o.delivery_city).name}`.toLowerCase().includes(q));
  });
  $('order-rows').innerHTML = orders.map(o => {
    const outcome = sim.outcomes.get(o.id), status = outcome?.status ?? 'unassigned';
    const conflicts = mode === 'verified' ? item.feasibility?.unassigned?.find(x => x.order === o.id)?.conflictsWithCurrentPlan : null;
    return `<tr><td>${esc(o.id)}</td><td>${esc(cityById.get(o.pickup_city).name)} <span class="muted">→</span> ${esc(cityById.get(o.delivery_city).name)}</td><td>${num(o.weight_kg)} kg<small>${esc(o.required_truck_type ?? 'Any truck type')}</small></td><td>${outcome?.truck ? `<button class="order-truck" data-truck="${esc(outcome.truck)}">${esc(outcome.truck)} ↗</button>` : '—'}</td><td><span class="status-badge ${esc(status)}">${esc(({ on_time: 'On time', unassigned: 'Unassigned', late: 'Late', too_late: 'Too late' })[status] ?? status)}</span>${conflicts?.length ? `<small>Window conflict: ${esc([...new Set(conflicts.map(c => c.order))].join(', '))}</small>` : ''}</td></tr>`;
  }).join('') || '<tr><td colspan="5">No orders match this filter.</td></tr>';
  $('order-count').textContent = `${orders.length} of ${item.raw.orders.length} orders`;
}
function renderReplay() {
  $('play').textContent = playing ? 'Ⅱ' : '▶'; $('play').setAttribute('aria-label', playing ? 'Pause route replay' : 'Play route replay');
  $('time').value = Math.round(minute / maxMinute * 1000);
  $('time').setAttribute('aria-valuetext', clockLabel(minute));
  $('replay-clock').textContent = clockLabel(minute);
  $('replay-count').textContent = `${deliveredAt(routes, minute)} / ${sim.metrics.orders_fulfilled} deliveries complete`;
  const states = { driving: 0, service: 0, rest: 0, complete: 0 };
  let focus;
  $('truck-markers').querySelectorAll('[data-truck]').forEach(el => {
    const route = routes.find(r => r.id === el.dataset.truck), p = truckAt(route, minute), leg = route.mapLegs[p.index];
    const city = cityById.get(p.to);
    const position = p.from !== p.to && leg ? pointAt(leg, p.fraction) : projection(city.longitude, city.latitude);
    el.setAttribute('transform', `translate(${position})`);
    const driving = p.state === 'Driving', resting = ['Break', 'Daily rest'].includes(p.state);
    el.dataset.state = p.state;
    el.classList.toggle('moving', driving && playing);
    el.classList.toggle('resting', resting);
    el.classList.toggle('complete', p.state === 'Complete');
    if (leg && p.from !== p.to) {
      const before = pointAt(leg, Math.max(0, p.fraction - .001)), after = pointAt(leg, Math.min(1, p.fraction + .001));
      el.querySelector('.truck-body').setAttribute('transform', `rotate(${Math.atan2(after[1] - before[1], after[0] - before[0]) * 180 / Math.PI})`);
    } else el.querySelector('.truck-body').removeAttribute('transform');
    el.querySelector('.truck-state-icon').textContent = resting ? 'Ⅱ' : p.state === 'Complete' ? '✓' : ['Loading', 'Unloading'].includes(p.state) ? (p.state === 'Loading' ? '↑' : '↓') : '';
    el.querySelector('title').textContent = `${route.id} · ${p.state} · ${p.order} · ${num(p.load)} kg`;
    states[driving ? 'driving' : resting ? 'rest' : p.state === 'Complete' ? 'complete' : 'service']++;
    const card = $('fleet-list').querySelector(`[data-truck="${route.id}"]`);
    if (card) {
      card.querySelector('.truck-orders').textContent = `${deliveredAt([route], minute)} / ${route.stops.filter(s => s.fulfilled).length} delivered`;
      card.querySelector('.truck-journey').textContent = p.state === 'Complete' ? `Complete · ${city.name}` : `${p.state} · ${p.from === p.to ? city.name : cityById.get(p.from).name + ' → ' + city.name}`;
      card.querySelector('.truck-load span').style.width = `${Math.min(100, p.load / route.capacity_kg * 100)}%`;
      card.querySelector('.truck-details span:last-child').textContent = `${num(p.load)} / ${num(route.capacity_kg)} kg`;
    }
    if (route.id === selectedTruck) focus = { route, p, position };
  });
  for (const [key, value] of Object.entries(states)) $('state-' + key).textContent = value;
  $('replay-state').textContent = playing ? 'REPLAY RUNNING' : minute >= maxMinute ? 'REPLAY COMPLETE' : 'REPLAY PAUSED';
  if (focus) {
    const { route, p, position } = focus, stop = route.stops[p.index];
    $('hud-truck').textContent = route.id;
    $('hud-type').textContent = route.type;
    $('hud-state').textContent = p.state;
    $('hud-state').dataset.state = p.state;
    $('hud-journey').textContent = stop ? `${stop.action === 'pickup' ? 'Pickup' : 'Deliver'} ${p.order} · ${cityById.get(stop.city).name}` : `Route complete · ${cityById.get(p.to).name}`;
    $('hud-time').textContent = stop ? `${p.state === 'Driving' ? 'Arrives ' + clockLabel(stop.arrival_min) : 'Until ' + clockLabel(p.end)}` : `${deliveredAt([route], minute)} deliveries · ${num(route.total_km)} km`;
    $('hud-load').textContent = `${num(p.load)} / ${num(route.capacity_kg)} kg`;
    $('hud-load-bar').style.width = `${Math.min(100, p.load / route.capacity_kg * 100)}%`;
    $('hud-stop').textContent = stop ? `STOP ${p.index + 1} / ${route.stops.length}` : `${route.stops.length} STOPS COMPLETE`;
    $('previous-stop').disabled = !route.stops.some(s => s.arrival_min < minute - .01);
    $('next-stop').disabled = !route.stops.some(s => s.arrival_min > minute + .01);
    $('route-trails').querySelectorAll('path').forEach(el => {
      const i = Number(el.dataset.trail), progress = i < p.index ? 1 : i > p.index ? 0 : (p.from === p.to ? 1 : p.fraction);
      el.setAttribute('stroke-dasharray', `${progress} 1`);
      el.style.opacity = progress > 0 ? 1 : 0;
    });
    $('stop-list').querySelectorAll('[data-stop]').forEach(el => {
      const i = Number(el.dataset.stop);
      el.classList.toggle('current-stop', i === p.index);
      el.classList.toggle('completed-stop', route.stops[i].departure_min <= minute);
      if (i === p.index) el.setAttribute('aria-current', 'step'); else el.removeAttribute('aria-current');
    });
    if (following) { pan = [500 - position[0] * zoom, 270 - position[1] * zoom]; applyView(); }
  }
}
function animate(now) {
  if (playing && sim) { minute = Math.min(maxMinute, minute + Math.min(.1, (now - previousFrame) / 1000) * Number($('speed').value)); if (minute >= maxMinute) playing = false; renderReplay(); }
  previousFrame = now; requestAnimationFrame(animate);
}
function drawChart(points) {
  if (!points.length) return;
  const width = 650, height = 190, low = Math.max(0, Math.min(...points.map(p => p.score)) - .4), high = Math.min(1000, Math.max(low + .5, ...points.map(p => p.score)) + .1);
  const maxTime = Math.max(1000, points.at(-1).elapsedMs), x = p => 47 + p.elapsedMs / maxTime * (width - 62), y = v => height - 28 - (v - low) / (high - low) * (height - 46);
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${x(p)},${y(p.score)}`).join('');
  $('convergence').innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Actual candidate score over elapsed search time"><defs><linearGradient id="chart-fill" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#c8ef86" stop-opacity=".2"/><stop offset="1" stop-color="#c8ef86" stop-opacity="0"/></linearGradient></defs>${[0, .5, 1].map(t => { const v = low + (high - low) * t; return `<line x1="47" x2="635" y1="${y(v)}" y2="${y(v)}" stroke="#2e4433" stroke-dasharray="3 5"/><text x="0" y="${y(v) + 3}" fill="#77906c" font-size="9" font-family="monospace">${v.toFixed(1)}</text>`; }).join('')}<path d="${line}L${x(points.at(-1))},${height - 28}L${x(points[0])},${height - 28}Z" fill="url(#chart-fill)"/><path d="${line}" fill="none" stroke="#c9ee8d" stroke-width="2"/><circle cx="${x(points.at(-1))}" cy="${y(points.at(-1).score)}" r="3" fill="#d4f779"/><text x="47" y="185" fill="#77906c" font-size="9" font-family="monospace">0 s</text><text x="635" text-anchor="end" y="185" fill="#77906c" font-size="9" font-family="monospace">${(maxTime / 1000).toFixed(1)} s</text></svg>`;
}
function setBusy(busy) {
  $('lab-form').querySelectorAll('select,input,#run').forEach(el => el.disabled = busy);
  $('cancel').hidden = !busy;
  if (!busy) { clearInterval(elapsedTimer); worker?.terminate(); worker = undefined; }
}
function runExperiment(event) {
  event.preventDefault(); if (worker) return;
  const item = data.scenarios.find(s => s.id === $('lab-scenario').value);
  const count = Number($('seed-count').value), seconds = Number($('budget').value);
  job = { item, points: [], start: performance.now(), seeds: count, seconds, completed: false };
  $('inspect-live').hidden = true; $('live-score').textContent = '—'; $('live-count').textContent = '—'; $('live-iterations').textContent = '0';
  $('lab-status').textContent = `CONSTRUCTING ${item.name.toUpperCase()} PLAN`;
  $('lab-note').textContent = 'Reserving timed orders and constructing the first feasible routes…';
  $('operator-bars').innerHTML = ''; $('convergence').innerHTML = '<div class="chart-empty">Building the first candidate…</div>';
  const options = { seconds, seeds: Array.from({ length: count }, (_, i) => i + 1), strategy: $('strategy').value,
    fulfillmentFirst: $('fulfillment-first').checked, warmPlan: $('warm-start').checked ? item.plan : undefined };
  try { worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' }); }
  catch (error) { notify('Could not start the optimizer: ' + error.message); return; }
  setBusy(true);
  elapsedTimer = setInterval(() => $('lab-elapsed').textContent = `${((performance.now() - job.start) / 1000).toFixed(1)} s`, 100);
  worker.onerror = e => { setBusy(false); $('lab-status').textContent = 'EXPERIMENT FAILED'; notify('Optimizer error: ' + e.message); };
  worker.onmessage = ({ data: message }) => {
    if (message.type === 'progress') {
      const p = message.progress; job.points.push(p); if (job.points.length > 600) job.points.splice(1, 1);
      $('lab-status').textContent = `SEARCHING ${item.name.toUpperCase()} · SEED ${p.seedIndex + 1} / ${count}`;
      $('live-score').textContent = num(p.score, 2); $('live-count').textContent = `${p.fulfilled}/${item.raw.orders.length}`;
      $('live-iterations').textContent = num(p.iterations);
      $('lab-note').textContent = 'Adaptive removal + repair · candidate scores from the real search';
      drawChart(job.points);
      const ops = Object.entries(p.operators.destroy), max = Math.max(...ops.map(([, v]) => v));
      $('operator-bars').innerHTML = ops.map(([name, weight]) => `<div title="${esc(name)} · adaptive weight ${weight}"><i style="width:${100 * weight / max}%"></i><small>${esc(name)}</small></div>`).join('');
    } else if (message.type === 'seed') {
      $('lab-note').textContent = `Seed ${message.run.seed} completed · ${num(message.run.score, 2)} points · ${message.run.fulfilled} delivered`;
    } else if (message.type === 'result') {
      try {
        const result = message.result, checked = simulatePlan(buildScenario(item.raw), result.plan);
        if (!checked.validation.is_valid || checked.score !== result.score) throw new Error('Result failed independent browser verification.');
        results.set(item.id, result); job.completed = true;
        $('lab-status').textContent = `${item.name.toUpperCase()} · VERIFIED LOCALLY`;
        $('live-score').textContent = num(checked.score, 2); $('live-count').textContent = `${checked.metrics.orders_fulfilled}/${item.raw.orders.length}`;
        $('lab-note').textContent = `${checked.validation.violations.length} violations · ${checked.metrics.orders_late} late · ${num(checked.metrics.empty_km)} empty km. Not submitted to the API.`;
        $('inspect-live').hidden = false;
        if (item.id === current().id) document.querySelector('#plan-modes button[data-mode="live"]').disabled = false;
      } catch (error) { $('lab-status').textContent = 'VERIFICATION FAILED'; notify(error.message); }
      setBusy(false);
    } else if (message.type === 'error') { setBusy(false); $('lab-status').textContent = 'EXPERIMENT FAILED'; notify(message.message); }
  };
  worker.postMessage({ raw: item.raw, options });
}
function renderEvidence() {
  $('evidence-rows').innerHTML = data.scenarios.map((s, i) => {
    const r = s.official.response;
    return `<tr><td>${s.name}<small>${esc(s.official.receivedAt)}</small></td><td>${num(r.score, 2)}<small>/ 1,000 · server confirmed</small></td><td>${r.metrics.orders_fulfilled} / ${r.metrics.orders_total}</td><td>${r.metrics.orders_late}</td><td>${r.validation.violations.length}</td><td><button data-response="${i}">Download JSON ↗</button></td></tr>`;
  }).join('');
}
const tour = [
  { title: 'A perfect small dispatch.', copy: '20 orders, all delivered. Zero empty kilometres. The server confirmed 1,000 points. Press play to follow the actual truck schedules.', target: '.workspace', action: () => setScenario(0) },
  { title: 'See what optimization changes.', copy: 'Switching to the organizers’ sample shows the same inputs with fewer orders served. The comparison keeps distance, cost, and CO₂ visible alongside points.', target: '.insight-grid', action: () => { mode = 'sample'; render(); } },
  { title: 'Constraints are part of the story.', copy: 'On Big, 115 orders is the proven maximum under these inputs. The five omissions are explained by scarce trucks and conflicting windows, with zero rule violations.', target: '.constraint-panel', action: () => { setScenario(2); $('order-filter').value = 'unassigned'; renderOrders(); } },
  { title: 'Run the algorithm, live.', copy: 'Choose a budget and press Run optimizer. This is our real ALNS engine in a browser worker. Watch the score, then inspect and export the resulting plan.', target: '#lab', action: () => { $('lab-scenario').value = 'scenario_middle'; } },
  { title: 'Finish with the evidence.', copy: 'Every result here comes from your actual Swagger responses. New live runs are clearly separated from server-confirmed submissions. Download the JSON to inspect the evidence.', target: '#evidence', action: () => {} }
];
function showTour() {
  document.querySelectorAll('.presentation-focus').forEach(el => el.classList.remove('presentation-focus'));
  const step = tour[tourIndex]; step.action();
  $('tour-step').textContent = `PRESENTATION / ${String(tourIndex + 1).padStart(2, '0')} OF ${tour.length}`;
  $('tour-title').textContent = step.title; $('tour-copy').textContent = step.copy;
  $('tour-prev').disabled = tourIndex === 0; $('tour-next').textContent = tourIndex === tour.length - 1 ? 'Finish ✓' : 'Next →';
  const target = document.querySelector(step.target); target.classList.add('presentation-focus'); target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (!$('tour').open) $('tour').show(); document.body.classList.add('presenting');
}
function closeTour() { $('tour').close(); document.body.classList.remove('presenting'); document.querySelectorAll('.presentation-focus').forEach(el => el.classList.remove('presentation-focus')); $('present').focus({ preventScroll: true }); }
function wireAtlas() {
  const svg = $('map');
  const mapPoint = e => new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
  let drag;
  svg.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const point = mapPoint(e); drag = { point, pan: [...pan], moved: false };
  });
  svg.addEventListener('pointermove', e => {
    if (!drag) return;
    const point = mapPoint(e), dx = point.x - drag.point.x, dy = point.y - drag.point.y;
    if (Math.hypot(dx, dy) < 4 && !drag.moved) return;
    svg.setPointerCapture(e.pointerId); drag.moved = true; following = false; pan = [drag.pan[0] + dx, drag.pan[1] + dy];
    svg.classList.add('dragging'); applyView();
  });
  const endDrag = () => { if (drag?.moved) draggedUntil = performance.now() + 250; drag = null; svg.classList.remove('dragging'); };
  svg.addEventListener('pointerup', endDrag); svg.addEventListener('pointercancel', endDrag);
  svg.addEventListener('wheel', e => { e.preventDefault(); following = false; const p = mapPoint(e); setZoom(zoom * Math.exp(-e.deltaY * .002), [p.x, p.y]); }, { passive: false });
  svg.addEventListener('keydown', e => {
    if (e.target !== svg) return;
    if (e.key === '+' || e.key === '=') { e.preventDefault(); setZoom(zoom * 1.25); }
    if (e.key === '-') { e.preventDefault(); setZoom(zoom / 1.25); }
    if (e.key === 'Home') { e.preventDefault(); fitMap(); }
    const movement = { ArrowLeft: [45, 0], ArrowRight: [-45, 0], ArrowUp: [0, 45], ArrowDown: [0, -45] }[e.key];
    if (movement) { e.preventDefault(); following = false; pan = pan.map((p, i) => p + movement[i]); applyView(); }
  });
  for (const id of ['stop-list', 'stop-markers']) $(id).addEventListener('click', e => { const stop = e.target.closest('[data-stop]'); if (stop && performance.now() > draggedUntil) jumpStop(Number(stop.dataset.stop)); });
  $('stop-markers').addEventListener('keydown', e => { const stop = e.target.closest('[data-stop]'); if (stop && ['Enter', ' '].includes(e.key)) { e.preventDefault(); jumpStop(Number(stop.dataset.stop)); } });
  $('follow-truck').onclick = () => { following = !following; if (following && zoom < 1.8) setZoom(1.8); applyView(); renderReplay(); };
  $('toggle-routes').onclick = e => { showRoutes = !showRoutes; e.currentTarget.setAttribute('aria-pressed', String(showRoutes)); applyView(); };
  $('toggle-labels').onclick = e => { showLabels = !showLabels; e.currentTarget.setAttribute('aria-pressed', String(showLabels)); applyView(); };
  $('previous-stop').onclick = () => stepStop(-1); $('next-stop').onclick = () => stepStop(1);
  const expand = value => {
    document.querySelector('.map-card').classList.toggle('expanded', value);
    document.body.classList.toggle('map-expanded', value);
    $('expand-map').setAttribute('aria-pressed', String(value));
    $('expand-map').textContent = value ? '↙ Close map' : '↗ Expand';
    $('expand-map').focus({ preventScroll: true });
  };
  $('expand-map').onclick = () => expand(!document.body.classList.contains('map-expanded'));
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('map-expanded')) expand(false); });
}
function wire() {
  $('scenarios').addEventListener('click', e => { const b = e.target.closest('[data-scenario]'); if (b) setScenario(Number(b.dataset.scenario)); });
  $('plan-modes').addEventListener('click', e => { const b = e.target.closest('[data-mode]'); if (b && !b.disabled) { setScenario(selected, b.dataset.mode); } });
  for (const id of ['fleet-list', 'map', 'order-rows']) $(id).addEventListener('click', e => { const b = e.target.closest('[data-truck]'); if (b && performance.now() > draggedUntil) selectTruck(b.dataset.truck); });
  $('map').addEventListener('keydown', e => { if (['Enter', ' '].includes(e.key)) { const b = e.target.closest('[data-truck]'); if (b) { e.preventDefault(); selectTruck(b.dataset.truck); } } });
  $('truck-select').addEventListener('change', e => selectTruck(e.target.value));
  $('clear-truck').onclick = $('close-inspector').onclick = () => selectTruck('all');
  $('zoom-in').onclick = () => setZoom(zoom * 1.25); $('zoom-out').onclick = () => setZoom(zoom / 1.25); $('zoom-reset').onclick = fitMap;
  $('play').onclick = () => { if (minute >= maxMinute) minute = 0; playing = !playing; renderReplay(); };
  $('time').oninput = e => { playing = false; minute = Number(e.target.value) / 1000 * maxMinute; renderReplay(); };
  $('replay-reset').onclick = () => { minute = 0; playing = false; renderReplay(); };
  wireAtlas();
  $('order-search').oninput = $('order-filter').onchange = renderOrders;
  $('export-plan').onclick = () => download(activePlan(), `${current().id}.${mode}.plan.json`);
  $('evidence-rows').onclick = e => { const b = e.target.closest('[data-response]'); if (b) { const s = data.scenarios[Number(b.dataset.response)]; download(s.official.response, `${s.id}.server-score.json`); } };
  $('lab-form').onsubmit = runExperiment;
  $('cancel').onclick = () => { setBusy(false); $('lab-status').textContent = 'EXPERIMENT STOPPED'; $('lab-note').textContent = 'Search stopped. The verified submission remains available in the studio.'; };
  $('inspect-live').onclick = () => { setScenario(data.scenarios.indexOf(job.item), 'live'); $('studio').scrollIntoView({ behavior: 'smooth' }); };
  $('import-plan').onchange = async e => {
    const file = e.target.files[0]; if (!file) return;
    try {
      if (file.size > 2_000_000) throw new Error('Choose a plan smaller than 2 MB.');
      const value = JSON.parse(await file.text()), item = current(), plan = extractPlan(value);
      if (value.scenario && value.scenario !== item.id) throw new Error('This artifact belongs to another scenario. Select that scenario first.');
      if (value.fingerprint && value.fingerprint !== item.fingerprint) throw new Error('This plan uses a different scenario snapshot.');
      const checked = simulatePlan(scn, plan);
      if (!checked.validation.is_valid) throw new Error(checked.validation.violations[0]?.message ?? 'The plan contains rule violations.');
      results.set(item.id, { plan, score: checked.score, metrics: checked.metrics });
      setScenario(selected, 'live');
      notify(`Imported plan: ${num(checked.score, 2)} points, ${checked.metrics.orders_fulfilled} fulfilled. Local result.`);
      $('studio').scrollIntoView({ behavior: 'smooth' });
    } catch (error) { notify('Import failed: ' + error.message); }
    finally { e.target.value = ''; }
  };
  $('present').onclick = () => { tourIndex = 0; showTour(); };
  $('tour-close').onclick = closeTour; $('tour-prev').onclick = () => { tourIndex--; showTour(); };
  $('tour-next').onclick = () => { if (++tourIndex >= tour.length) closeTour(); else showTour(); };
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('tour').open) closeTour(); });
  const observer = new IntersectionObserver(entries => { for (const entry of entries) if (entry.isIntersecting) document.querySelectorAll('.nav-link').forEach(a => a.classList.toggle('active', a.getAttribute('href') === '#' + entry.target.id)); }, { rootMargin: '-10% 0px -65% 0px' });
  for (const id of ['studio', 'lab', 'evidence']) observer.observe($(id));
}
try {
  const loaded = await Promise.all([fetch('./data.json'), fetch('./assets/europe.json')]);
  if (loaded.some(r => !r.ok)) throw new Error('Could not load the bundled scenarios.');
  [data, geo] = await Promise.all(loaded.map(r => r.json()));
  $('lab-scenario').innerHTML = data.scenarios.map(s => `<option value="${s.id}">${s.name} · ${s.raw.orders.length} orders</option>`).join('');
  wire(); render(); renderEvidence(); $('loading').hidden = true; requestAnimationFrame(animate);
} catch (error) { $('loading').querySelector('h2').textContent = 'The studio could not load.'; $('loading').querySelector('p').textContent = error.message + ' Start the local server with npm run portal, or reload the hosted portal.'; console.error(error); }
