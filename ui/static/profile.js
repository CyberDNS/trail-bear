// Elevation profile of the open trail, linked to its map: pointing at the
// profile shows the place on the map, and pointing at the track on the map
// shows it in the profile. Distances are in metres from the start.

const SHADE_COLOR = '#4a48b8', SUN_COLOR = '#d97706';
const isShaded = pct => pct >= 50;

let profile = null;          // points and shade of the track, see buildProfile
let profileChart = null;     // scales and elements of the drawn chart
let profileMarker = null;    // the position on the map

const metresBetween = (a, b) =>
  Math.hypot(b[0] - a[0], (b[1] - a[1]) * Math.cos(a[0] * Math.PI / 180)) * 111195;

function buildProfile(track) {
  const points = [];
  const shade = [];          // runs of { from, to, shaded }
  let distance = 0, gain = 0, loss = 0;
  track.segments.forEach((segment, s) => {
    const start = distance;
    let elevation = segment.find(p => p[2] != null)?.[2] ?? null;
    let reference = elevation;
    segment.forEach((point, i) => {
      if (i) distance += metresBetween(segment[i - 1], point);
      elevation = point[2] ?? elevation;
      // Counted like on the server (track_stats): from 1 m of change
      if (Math.abs(elevation - reference) >= 1) {
        gain += Math.max(elevation - reference, 0);
        loss += Math.max(reference - elevation, 0);
        reference = elevation;
      }
      const { x, y } = L.CRS.EPSG3857.project(L.latLng(point[0], point[1]));
      points.push({ distance, gain, loss, lat: point[0], lon: point[1], elevation, x, y, gap: i === 0 });
    });
    const pieces = track.shade.pieces?.[s] ?? [];
    pieces.forEach((pct, i) => {
      const to = i === pieces.length - 1 ? distance : start + (i + 1) * track.shade.piece_m;
      const last = shade.at(-1);
      if (last && last.shaded === isShaded(pct)) last.to = to;
      else shade.push({ from: last?.to ?? 0, to, shaded: isShaded(pct) });
    });
  });
  const elevations = points.map(p => p.elevation).filter(e => e != null);
  return {
    points, shade, length: distance,
    min: elevations.length ? Math.min(...elevations) : null,
    max: elevations.length ? Math.max(...elevations) : null,
  };
}

// The place at a distance from the start
function placeAt(distance) {
  const { points, length, shade } = profile;
  distance = Math.max(0, Math.min(length, distance));
  let low = 0, high = points.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (points[middle].distance < distance) low = middle + 1; else high = middle;
  }
  const b = points[low], a = b.gap ? b : points[low - 1];
  const f = b.distance > a.distance ? (distance - a.distance) / (b.distance - a.distance) : 0;
  const between = key => a[key] == null || b[key] == null ? null : a[key] + (b[key] - a[key]) * f;
  return {
    distance, lat: between('lat'), lon: between('lon'), elevation: between('elevation'),
    gain: between('gain'), loss: between('loss'),
    shaded: shade.find(run => distance <= run.to)?.shaded ?? null,
  };
}

// How far along the line a-b its closest point to a place is (0-1), and the
// squared distance to it
function closestOnLine(a, b, at) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const f = Math.max(0, Math.min(1, ((at.x - a.x) * dx + (at.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
  return { f, off: (a.x + dx * f - at.x) ** 2 + (a.y + dy * f - at.y) ** 2 };
}

// The distance from the start of the point on the track that is closest to a place
function nearestDistance(latlng) {
  const at = L.CRS.EPSG3857.project(latlng);
  let best = Infinity, result = 0;
  profile.points.forEach((b, i) => {
    if (b.gap) return;
    const a = profile.points[i - 1];
    const { f, off } = closestOnLine(a, b, at);
    if (off < best) { best = off; result = a.distance + (b.distance - a.distance) * f; }
  });
  return result;
}

// ── Drawing ────────────────────────────────────────────────────────────────

const PLOT = { left: 46, right: 14, top: 10, height: 104, strip: 12 };

function niceStep(range, count) {
  const rough = range / count, power = 10 ** Math.floor(Math.log10(rough));
  return [1, 2, 5, 10].map(m => m * power).find(step => step >= rough);
}

function renderProfile(track) {
  const el = $('tvProfile');
  profileChart = null;
  showPlace(null);
  if (!track?.segments.length) { profile = null; el.innerHTML = ''; return; }
  profile = buildProfile(track);
  const { pct, error } = track.shade;
  const hasElevation = profile.min != null;
  el.innerHTML = `
    <div class="pf-head">
      <h3>${hasElevation ? 'Elevation and shade' : 'Shade'}</h3>
      <div class="pf-readout" id="pfReadout" aria-live="polite"></div>
    </div>
    <div id="pfChart" tabindex="0" role="slider" aria-label="Position along the trail" aria-valuemin="0"
         aria-valuemax="${Math.round(profile.length)}" aria-valuenow="0"></div>
    <div id="pfProgress" class="pf-progress" hidden></div>
    <div class="pf-legend">
      ${pct != null ? `<strong>${pct} % shade in summer</strong>
        <span><i style="background:${SHADE_COLOR}"></i>Shade</span><span><i style="background:${SUN_COLOR}"></i>Sun</span>`
        : `<span>${error ? `Shade: ${esc(error)}.` : 'Shade is being calculated…'}</span>`}
    </div>
    ${pct != null ? '<p class="pf-source">Shade of trees at midday in July. Tree heights: Meta / WRI, CC BY 4.0</p>' : ''}`;
  drawChart();
  showPlace(null);

  const chart = $('pfChart');
  const point = e => showPlace(profileChart.toDistance(e.clientX - chart.getBoundingClientRect().left));
  chart.addEventListener('pointerdown', point);
  chart.addEventListener('pointermove', point);
  chart.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') showPlace(null); });
  chart.addEventListener('blur', () => showPlace(null));
  chart.addEventListener('keydown', e => {
    const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    showPlace((profileChart.place?.distance ?? 0) + step * profile.length / 100);
  });
}

function drawChart() {
  const width = $('pfChart').clientWidth;
  if (!width || !profile) return;
  const { points, shade, length, min, max } = profile;
  const hasElevation = min != null;
  const plotHeight = hasElevation ? PLOT.height : 0;
  const plotWidth = width - PLOT.left - PLOT.right;
  const bottom = PLOT.top + plotHeight;
  const stripTop = bottom + 4;
  const height = stripTop + (shade.length ? PLOT.strip : 0) + 22;
  const x = d => PLOT.left + d / length * plotWidth;

  let svg = '', y = () => bottom;
  if (hasElevation) {
    // At least 100 m high, so that a flat trail does not look like a mountain
    const middle = (min + max) / 2, half = Math.max(max - min, 100) / 2 * 1.05;
    y = e => bottom - (e - middle + half) / (2 * half) * plotHeight;
    const step = niceStep(2 * half, 3);
    for (let e = Math.ceil((middle - half) / step) * step; e <= middle + half; e += step) {
      svg += `<line class="pf-grid" x1="${PLOT.left}" x2="${width - PLOT.right}" y1="${y(e)}" y2="${y(e)}"/>
        <text x="${PLOT.left - 8}" y="${y(e) + 4}" text-anchor="end">${e} m</text>`;
    }
    const every = Math.ceil(points.length / 2000);   // more points than pixels are of no use
    const line = points.filter((p, i) => i % every === 0 || i === points.length - 1)
      .map(p => `${x(p.distance).toFixed(1)},${y(p.elevation).toFixed(1)}`).join('L');
    svg += `<path class="pf-area" d="M${x(0)},${bottom}L${line}L${x(length)},${bottom}Z"/><path class="pf-line" d="M${line}"/>`;
  }
  shade.forEach(run => {
    svg += `<rect x="${x(run.from).toFixed(1)}" y="${stripTop}" width="${Math.max(x(run.to) - x(run.from), .5).toFixed(1)}"
      height="${PLOT.strip}" fill="${run.shaded ? SHADE_COLOR : SUN_COLOR}"/>`;
  });
  const km = length / 1000, kmStep = niceStep(km, width > 700 ? 10 : 5);
  for (let k = 0; k <= km; k += kmStep) {
    svg += `<text x="${x(k * 1000)}" y="${height - 4}" text-anchor="middle">${fmtNum(Number(k.toFixed(2)))}${k + kmStep > km ? ' km' : ''}</text>`;
  }
  $('pfChart').innerHTML = `<svg width="${width}" height="${height}" aria-hidden="true">${svg}
    <rect id="pfDone" y="${PLOT.top}" width="0" height="${height - 20 - PLOT.top}"/>
    <g id="pfBear" visibility="hidden"><image href="static/icons/icon.svg" x="-11" y="-11" width="22" height="22"/></g>
    <g id="pfCursor" visibility="hidden"><line y1="${PLOT.top}" y2="${height - 20}"/>${hasElevation ? '<circle r="5"/>' : ''}</g></svg>`;
  profileChart = { width, x, y, place: null, toDistance: px => (px - PLOT.left) / plotWidth * length };
  showProgress();
}

// Marks a place in the profile and on the map; null removes the marks
function showPlace(distance) {
  if (profileMarker) { profileMarker.remove(); profileMarker = null; }
  if (!profile || !profileChart) return;
  const cursor = document.getElementById('pfCursor'), readout = $('pfReadout');
  if (distance == null) {
    profileChart.place = null;
    cursor.setAttribute('visibility', 'hidden');
    readout.textContent = profile.min != null ? `${fmtNum(profile.min, 0)} – ${fmtNum(profile.max, 0, ' m')}` : '';
    return;
  }
  const place = profileChart.place = placeAt(distance);
  const kilometres = fmtNum(place.distance / 1000, 1, ' km');
  const text = [
    kilometres,
    place.elevation != null && fmtNum(place.elevation, 0, ' m'),
    place.shaded != null && (place.shaded ? 'Shade' : 'Sun'),
  ].filter(Boolean).join(' · ');
  readout.textContent = text;
  $('pfChart').setAttribute('aria-valuenow', Math.round(place.distance));
  $('pfChart').setAttribute('aria-valuetext', text);
  cursor.setAttribute('visibility', 'visible');
  cursor.setAttribute('transform', `translate(${profileChart.x(place.distance)},0)`);
  cursor.querySelector('circle')?.setAttribute('cy', profileChart.y(place.elevation));
  profileMarker = L.circleMarker([place.lat, place.lon], {
    radius: 7, weight: 3, color: '#fff', fillColor: '#1e1e1e', fillOpacity: 1, interactive: false,
  }).bindTooltip(text, { permanent: true, direction: 'auto', offset: [8, 0] }).addTo(trackMap);
}

new ResizeObserver(() => {
  if (!profile || $('pfChart')?.clientWidth === profileChart?.width) return;
  drawChart();
}).observe(document.getElementById('tvProfile'));
