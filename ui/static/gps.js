// The own position: a bear on the maps, and the progress along the open trail.
// The position stays in the browser; it is never sent to the server.

const GPS_ICON = '<path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.2"/>';
const STALE_AFTER_MS = 60000;

const gps = { watch: null, fix: null, views: [] };

// Adds the button and the bear to a map. canFollow tells whether the map may be
// moved to the position at the moment.
function addGpsTo(map, { position, zoom, canFollow = () => true }) {
  const view = { map, zoom, canFollow, follow: false, layer: L.layerGroup().addTo(map), button: null };
  const control = L.control({ position });
  control.onAdd = () => {
    const bar = L.DomUtil.create('div', 'leaflet-bar gps-control');
    const button = view.button = L.DomUtil.create('button', '', bar);
    button.type = 'button';
    button.innerHTML = `<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true">${GPS_ICON}</svg>`;
    L.DomEvent.disableClickPropagation(bar);
    button.addEventListener('click', () => pressGps(view));
    return bar;
  };
  control.addTo(map);
  map.on('dragstart', () => { view.follow = false; drawGps(view); });
  gps.views.push(view);
  drawGps(view);
}

// Off -> on and follow -> (after moving the map: follow again) -> off
function pressGps(view) {
  if (gps.watch == null) {
    view.follow = view.canFollow();
    startGps();
  } else if (view.canFollow() && !view.follow) {
    view.follow = true;
    if (gps.fix) centreOn(view, true);
  } else {
    stopGps();
  }
  gps.views.forEach(drawGps);
}

function startGps() {
  if (!window.isSecureContext || !navigator.geolocation) {
    toast(window.isSecureContext ? 'This browser has no location' : 'The location needs HTTPS', true);
    return;
  }
  gps.watch = navigator.geolocation.watchPosition(onFix, onGpsError, {
    enableHighAccuracy: true, maximumAge: 5000, timeout: 30000,
  });
  localStorage.setItem('trailbear-gps', '1');
}

function stopGps() {
  if (gps.watch != null) navigator.geolocation.clearWatch(gps.watch);
  gps.watch = gps.fix = null;
  localStorage.removeItem('trailbear-gps');
  gps.views.forEach(view => { view.follow = false; drawGps(view); });
  showProgress();
}

function onFix({ coords, timestamp }) {
  if (gps.watch == null) return;
  const first = !gps.fix;
  gps.fix = { lat: coords.latitude, lon: coords.longitude, accuracy: coords.accuracy, time: timestamp };
  gps.views.forEach(view => {
    drawGps(view);
    if (view.follow) centreOn(view, first);
  });
  showProgress();
}

function onGpsError(error) {
  if (error.code === error.PERMISSION_DENIED) {
    stopGps();
    toast('Location not allowed. You can change this in the browser settings', true);
  } else if (!gps.fix) {
    toast('Still looking for your position…');   // the browser keeps trying
  }
}

function centreOn(view, zoomIn) {
  if (!view.canFollow()) return;
  const place = [gps.fix.lat, gps.fix.lon];
  if (zoomIn) view.map.setView(place, Math.max(view.map.getZoom(), view.zoom));
  else view.map.panTo(place);
}

function drawGps(view) {
  const on = gps.watch != null;
  view.button.classList.toggle('on', on);
  view.button.classList.toggle('following', on && view.follow);
  view.button.classList.toggle('waiting', on && !gps.fix);
  const label = !on ? 'Show my position' : view.canFollow() && !view.follow ? 'Go to my position' : 'Hide my position';
  view.button.title = label;
  view.button.setAttribute('aria-label', label);
  view.layer.clearLayers();
  if (!gps.fix) return;
  const place = [gps.fix.lat, gps.fix.lon];
  const old = Date.now() - gps.fix.time > STALE_AFTER_MS;
  L.circle(place, {
    radius: gps.fix.accuracy, weight: 1, color: '#1a6fa8', fillOpacity: .12, interactive: false,
  }).addTo(view.layer);
  L.marker(place, {
    icon: L.divIcon({
      className: `gps-bear${old ? ' old' : ''}`, iconSize: [34, 34], html: '<img src="static/icons/icon.svg" alt="My position">',
    }),
    interactive: false, keyboard: false, zIndexOffset: 1000,
  }).addTo(view.layer);
}
// A position that is not updated any more turns grey
setInterval(() => { if (gps.fix && Date.now() - gps.fix.time > STALE_AFTER_MS) gps.views.forEach(drawGps); }, 15000);

// After a reload, for example because the phone had closed the page on the way
if (localStorage.getItem('trailbear-gps') && window.isSecureContext) {
  navigator.permissions?.query({ name: 'geolocation' })
    .then(p => { if (p.state === 'granted' && gps.watch == null) { startGps(); gps.views.forEach(drawGps); } })
    .catch(() => {});
}

// ── Progress on the open trail ─────────────────────────────────────────────

const ON_TRAIL_M = 75;
const WALK_KEPT_MS = 12 * 3600 * 1000;

// Where on the trail the user was last: { trailId, distance, time, reverse }.
// Kept in the browser, because the start of a round trail is also its end.
let walk = null;
try { walk = JSON.parse(localStorage.getItem('trailbear-walk')); } catch { /* start anew */ }

function currentWalk() {
  if (walk?.trailId !== currentTrailId || Date.now() - walk.time > WALK_KEPT_MS) {
    walk = { trailId: currentTrailId, distance: null, time: 0, reverse: false };
  }
  return walk;
}

// The place on the track that fits best. Usually the closest one; where the
// trail passes twice, the one that can be reached since the last position.
function matchToTrack(fix, last) {
  const at = L.CRS.EPSG3857.project(L.latLng(fix.lat, fix.lon));
  const scale = Math.cos(fix.lat * Math.PI / 180);   // metres on the map are stretched
  const reach = last.distance == null ? 0 : 50 + 2 * (fix.time - last.time) / 1000;   // at up to 2 m/s
  let best = null;
  profile.points.forEach((b, i) => {
    if (b.gap) return;
    const a = profile.points[i - 1];
    const { f, off } = closestOnLine(a, b, at);
    const distance = a.distance + (b.distance - a.distance) * f;
    const metres = Math.sqrt(off) * scale;
    const walked = last.reverse ? profile.length - distance : distance;
    const unlikely = last.distance == null
      ? .006 * walked                                               // rather the start than the end
      : .05 * Math.max(0, Math.abs(distance - last.distance) - reach);
    if (!best || metres + unlikely < best.score) best = { score: metres + unlikely, metres, distance };
  });
  return best;
}

function showProgress() {
  const el = document.getElementById('pfProgress');
  if (!el || !profile || !profileChart) return;
  const bear = document.getElementById('pfBear'), done = document.getElementById('pfDone');
  bear.setAttribute('visibility', 'hidden');
  done.setAttribute('width', 0);
  el.hidden = !gps.fix;
  if (!gps.fix) return;

  const state = currentWalk();
  const match = matchToTrack(gps.fix, state);
  if (match.metres > Math.max(ON_TRAIL_M, Math.min(gps.fix.accuracy, 200))) {
    const far = match.metres < 1000 ? `${Math.round(match.metres / 10) * 10} m` : fmtNum(match.metres / 1000, 1, ' km');
    el.innerHTML = `<p>You are <strong>${far}</strong> from the trail (as the crow flies).</p>`;
    return;
  }
  state.distance = match.distance;
  state.time = gps.fix.time;
  localStorage.setItem('trailbear-walk', JSON.stringify(state));

  const place = placeAt(match.distance), end = profile.points.at(-1);
  const gone = state.reverse ? profile.length - match.distance : match.distance;
  // Walking the other way, every descent becomes an ascent
  const ascent = state.reverse ? place.loss : end.gain - place.gain;
  const value = (text, label) => `<div><strong>${text}</strong><span>${label}</span></div>`;
  el.innerHTML = value(fmtNum(gone / 1000, 1, ' km'), 'Done')
    + value(fmtNum((profile.length - gone) / 1000, 1, ' km'), 'To go')
    + (profile.min != null ? value('↑ ' + fmtNum(Math.round(ascent), 0, ' m'), 'Ascent to come') : '')
    + `<button type="button" onclick="turnAround()" title="I walk the trail the other way round" aria-label="I walk the trail the other way round"
         aria-pressed="${state.reverse}">⇄</button>`;

  const x = profileChart.x(match.distance);
  bear.setAttribute('transform', `translate(${x},${profileChart.y(place.elevation)})`);
  bear.setAttribute('visibility', 'visible');
  const from = profileChart.x(state.reverse ? match.distance : 0), to = profileChart.x(state.reverse ? profile.length : match.distance);
  done.setAttribute('x', from);
  done.setAttribute('width', Math.max(0, to - from));
}

function turnAround() {
  const state = currentWalk();
  state.reverse = !state.reverse;
  // At the start of a round trail the bear jumps to the other end
  if (Math.min(state.distance, profile.length - state.distance) < 300) state.distance = null;
  showProgress();
}
