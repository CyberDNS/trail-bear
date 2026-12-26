// ── State ─────────────────────────────────────────────────────────────────
let hikedFilter = '';
let debounceTimer = null;
let hasTrack = new Set();   // ids of the trails with a stored track
let viewMode = localStorage.getItem('trailbear-view') || 'cards';

// ── Remembered in this browser ─────────────────────────────────────────────
// Filters, sorting and the main map: { filters: {id: value}, hiked, tags, map, layer }
const FILTER_FIELDS = ['fSearch', 'fActivity', 'fMinKm', 'fMaxKm', 'fMinAsc', 'fMaxAsc', 'fMinDrive', 'fMaxDrive',
  'fMinShade', 'fMaxShade', 'fDateFrom', 'fDateTo'];
let savedUi = {};
try { savedUi = JSON.parse(localStorage.getItem('trailbear-ui')) ?? {}; } catch { /* start with the defaults */ }

function saveUi(changes) {
  Object.assign(savedUi, changes);
  try { localStorage.setItem('trailbear-ui', JSON.stringify(savedUi)); } catch { /* storage is full or blocked */ }
}

function saveFilters() {
  const filters = {};
  [...FILTER_FIELDS, 'sortBy'].forEach(id => {
    const { value } = document.getElementById(id);
    if (value) filters[id] = value;
  });
  saveUi({ filters, hiked: hikedFilter, tags: [...filterTags] });
}

function restoreFilters() {
  Object.entries(savedUi.filters ?? {}).forEach(([id, value]) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = value;
    if (el.tagName === 'SELECT' && el.selectedIndex < 0) el.value = '';   // the option no longer exists
  });
  setHiked(savedUi.hiked ?? '');
  (savedUi.tags ?? []).forEach(key => filterTags.add(key));
}

function setHiked(value) {
  hikedFilter = value;
  document.querySelectorAll('.toggle-btn').forEach(b => b.classList.toggle('active', b.dataset.val === value));
}

// Remembered filters must not make anybody wonder where the trails are
function showActiveFilters() {
  const active = FILTER_FIELDS.filter(id => document.getElementById(id).value).length + filterTags.size + (hikedFilter ? 1 : 0);
  document.getElementById('filterCount').textContent = active || '';
  const clear = document.getElementById('clearFilters');
  clear.hidden = !active;
  clear.textContent = `✕ ${active} filter${active === 1 ? '' : 's'}`;
}

// ── View & filter toggles ──────────────────────────────────────────────────
function setView(mode) {
  viewMode = mode;
  localStorage.setItem('trailbear-view', mode);
  document.getElementById('btnCards').classList.toggle('active', mode === 'cards');
  document.getElementById('btnList').classList.toggle('active', mode === 'list');
  document.getElementById('btnMap').classList.toggle('active', mode === 'map');
  document.getElementById('trailContainer').hidden = mode === 'map';
  document.getElementById('overviewMap').hidden = mode !== 'map';
  document.getElementById('sortBy').hidden = mode === 'map';
  loadTrails();
}

function toggleFilters() {
  const panel = document.getElementById('filterPanel');
  const btn = document.getElementById('filterToggleBtn');
  const open = panel.classList.toggle('open');
  btn.classList.toggle('active', open);
}

// ── API helpers ───────────────────────────────────────────────────────────
async function api(method, path, body) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const r = await fetch(path, opts);
  if (r.status === 204) return null;
  const data = await r.json();
  if (!r.ok) {
    const detail = Array.isArray(data.detail)
      ? data.detail.map(e => `${e.loc?.slice(-1)[0] ?? ''}: ${e.msg}`).join(', ')
      : (data.detail || r.statusText);
    throw new Error(detail);
  }
  return data;
}

function toast(msg, isError) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 3000);
}

// ── Stats ──────────────────────────────────────────────────────────────────
async function loadStats() {
  try {
    const s = await api('GET', '/api/stats');
    document.getElementById('statsBar').innerHTML = `
      <div class="stat"><span>${s.total}</span>trails</div>
      <div class="stat"><span>${s.hiked}</span>hiked</div>
      <div class="stat stat-todo"><span>${s.not_hiked}</span>to do</div>
      ${s.avg_rating ? `<div class="stat"><span>★${s.avg_rating}</span>avg</div>` : ''}
    `;
  } catch {}
}

// ── Load & render trails ───────────────────────────────────────────────────
function buildParams() {
  const p = new URLSearchParams();
  const v = id => document.getElementById(id).value;
  if (v('fSearch')) p.set('search', v('fSearch'));
  if (v('fActivity')) p.set('activity_type', v('fActivity'));
  filterTags.forEach(key => p.append('tags', key));
  if (hikedFilter !== '') p.set('hiked', hikedFilter);
  if (v('fMinKm')) p.set('min_length_km', v('fMinKm'));
  if (v('fMaxKm')) p.set('max_length_km', v('fMaxKm'));
  if (v('fMinAsc')) p.set('min_ascend_m', v('fMinAsc'));
  if (v('fMaxAsc')) p.set('max_ascend_m', v('fMaxAsc'));
  if (v('fMinDrive')) p.set('min_drive_duration_min', v('fMinDrive'));
  if (v('fMaxDrive')) p.set('max_drive_duration_min', v('fMaxDrive'));
  if (v('fMinShade')) p.set('min_shade_pct', v('fMinShade'));
  if (v('fMaxShade')) p.set('max_shade_pct', v('fMaxShade'));
  if (v('fDateFrom')) p.set('date_from', v('fDateFrom'));
  if (v('fDateTo')) p.set('date_to', v('fDateTo'));
  if (v('sortBy')) p.set('sort_by', v('sortBy'));
  p.set('limit', '500');
  return p;
}

async function loadTrails() {
  saveFilters();
  showActiveFilters();
  const container = document.getElementById('trailContainer');
  try {
    const [data, starts] = await Promise.all([
      api('GET', '/api/trails?' + buildParams()),
      api('GET', '/api/track-starts'),
    ]);
    hasTrack = new Set(starts.items.map(s => s.trail_id));
    document.getElementById('trailCount').textContent = `${data.count} trail${data.count !== 1 ? 's' : ''}`;
    if (viewMode === 'map') return renderOverviewMap(data.items, starts.items);
    if (!data.items.length) {
      container.innerHTML = '<div class="empty"><div class="icon">🏔️</div>No trails match your filters.</div>';
      return;
    }
    if (viewMode === 'list') {
      container.innerHTML = `
        <div class="table-scroll">
          <table class="trail-table">
            <thead><tr>
              <th>Name</th>
              <th class="num">km</th>
              <th class="num">Duration</th>
              <th class="num">↑ m</th>
              <th class="num">🚗 min</th>
              <th class="num">Shade</th>
              <th class="num">Last hiked</th>
              <th class="num">★</th>
              <th></th>
            </tr></thead>
            <tbody>${data.items.map(renderRow).join('')}</tbody>
          </table>
        </div>`;
    } else {
      container.innerHTML = `<div class="cards">${data.items.map(renderCard).join('')}</div>`;
    }
  } catch (e) {
    if (viewMode === 'map') return toast(e.message, true);
    container.innerHTML = `<div class="empty"><div class="icon">⚠️</div>${e.message}</div>`;
  }
}

// ── Maps ───────────────────────────────────────────────────────────────────
const HIKED_COLOR = '#2d7a4f', TODO_COLOR = '#e07b1f', TRACK_COLOR = '#d6246e';
const LINES_FROM_ZOOM = 12;
let trackLines = null;       // trail id -> its route, null when it has to be loaded again
let overviewTrails = [], overviewLines = null;
let overviewMap = null, overviewMarkers = null, overviewIds = null;

function createMap(id, controls = 'topright', options = {}) {
  const map = L.map(id, { zoomControl: false, ...options }).setView([49.6, 6.9], 9);
  L.control.zoom({ position: controls === 'topright' ? 'topleft' : controls }).addTo(map);
  const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  });
  const topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
    maxZoom: 17, attribution: '© OpenStreetMap, SRTM | © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
  });
  (savedUi.layer === 'Topographic' ? topo : osm).addTo(map);
  map.on('baselayerchange', e => saveUi({ layer: e.name }));
  L.control.layers({ 'Street': osm, 'Topographic': topo }, null, { position: controls }).addTo(map);
  // The trail panel, the filters and phone rotation all change the size
  new ResizeObserver(() => map.invalidateSize()).observe(map.getContainer());
  L.control.scale({ imperial: false }).addTo(map);
  return map;
}

function renderOverviewMap(trails, starts) {
  if (!overviewMap) {
    overviewMap = createMap('overviewMap');
    overviewLines = L.layerGroup().addTo(overviewMap);
    overviewMarkers = L.layerGroup().addTo(overviewMap);
    overviewMap.on('zoomend', updateOverviewLines);
    if (savedUi.map) {
      overviewMap.setView(savedUi.map.centre, savedUi.map.zoom);
      overviewIds = savedUi.map.trails;   // the same trails: no need to zoom to them
    }
    overviewMap.on('moveend', saveMap);
    addGpsTo(overviewMap, { position: 'topright', zoom: 13 });
    const legend = L.control({ position: 'bottomright' });
    legend.onAdd = () => {
      const el = L.DomUtil.create('div', 'map-legend');
      el.innerHTML = `<i style="background:${HIKED_COLOR}"></i>Hiked<br><i style="background:${TODO_COLOR}"></i>To do`;
      return el;
    };
    legend.addTo(overviewMap);
  }
  overviewMap.invalidateSize();
  overviewMarkers.clearLayers();

  const startById = new Map(starts.map(s => [s.trail_id, [s.lat, s.lon]]));
  const shown = trails.filter(t => startById.has(t.id));
  shown.forEach(t => {
    L.circleMarker(startById.get(t.id), {
      radius: 8, weight: 2, color: '#fff', fillOpacity: .95,
      fillColor: t.last_executed_on ? HIKED_COLOR : TODO_COLOR,
    }).bindTooltip(esc(t.name)).bindPopup(renderPopup(t)).addTo(overviewMarkers);
  });

  const missing = trails.length - shown.length;
  if (missing) document.getElementById('trailCount').textContent += ` · ${missing} without a track`;

  // Zoom only when the set of trails changed, not after an edit
  const ids = shown.map(t => t.id).sort().join();
  if (shown.length && ids !== overviewIds) {
    overviewMap.fitBounds(shown.map(t => startById.get(t.id)), { padding: [30, 30], maxZoom: 14 });
  }
  overviewIds = ids;
  overviewTrails = shown;
  saveMap();
  updateOverviewLines(true);
}

function saveMap() {
  if (viewMode !== 'map' || overviewIds == null) return;
  const { lat, lng } = overviewMap.getCenter();
  saveUi({ map: { centre: [lat, lng], zoom: overviewMap.getZoom(), trails: overviewIds } });
}

// Zoomed in, the overview shows the routes as well as the start points
async function updateOverviewLines(redraw) {
  const wanted = () => overviewMap.getZoom() >= LINES_FROM_ZOOM;
  if (!wanted()) { overviewLines.clearLayers(); return; }
  if (redraw !== true && overviewLines.getLayers().length) return;   // zoomed further in
  if (!trackLines || overviewTrails.some(t => !trackLines.has(t.id))) {
    try {
      const data = await api('GET', '/api/track-lines');
      trackLines = new Map(data.items.map(i => [i.trail_id, i.segments]));
    } catch (e) { toast(e.message, true); return; }
    if (!wanted()) return;
  }
  overviewLines.clearLayers();
  overviewTrails.forEach(t => {
    const segments = trackLines?.get(t.id);
    if (!segments) return;
    const line = L.polyline(segments, {
      color: t.last_executed_on ? HIKED_COLOR : TODO_COLOR, weight: 4, interactive: false,
    });
    const border = L.polyline(segments, { color: '#fff', weight: 9, opacity: .8 })
      .bindTooltip(esc(t.name), { sticky: true }).bindPopup(renderPopup(t))
      .on('mouseover', () => { line.setStyle({ weight: 7 }); border.bringToFront(); line.bringToFront(); })
      .on('mouseout', () => line.setStyle({ weight: 4 }));
    overviewLines.addLayer(border).addLayer(line);
  });
  overviewMarkers.eachLayer(marker => marker.bringToFront());
}

// Leaflet keeps clicks in a popup to itself, so it needs its own handler
function renderPopup(t) {
  return `<a class="map-popup" href="#/trail/${t.id}" onclick="openTrail(${t.id}); return false">
    <strong>${esc(t.name)}</strong>
    ${fmtNum(t.distance_km, 1, ' km')} · ↑ ${fmtNum(t.elevation_gain_m, 0, ' m')} · 🚗 ${fmtNum(t.drive_time_min, 0, ' min')}
    ${t.shade_pct != null ? `<br>${t.shade_pct} % shade` : ''}
    ${t.last_executed_on ? `<br>Hiked ${fmtDate(t.last_executed_on)}` : ''}
    ${t.avg_overall_rating != null ? ` · <span class="stars">★</span> ${fmtNum(t.avg_overall_rating, 1)}` : ''}
    <em>Open trail ›</em>
  </a>`;
}

function fmtDur(min) {
  if (min == null) return '—';
  const h = Math.floor(min / 60), m = Math.round(min % 60);
  return h > 0 ? `${h}h ${String(m).padStart(2,'0')}m` : `${m}m`;
}
function fmtNum(v, dec, suffix) {
  if (v == null) return '—';
  const opts = typeof dec === 'number'
    ? { minimumFractionDigits: dec, maximumFractionDigits: dec }
    : {};
  return Number(v).toLocaleString(undefined, opts) + (suffix || '');
}
function fmtDate(s) {
  if (!s) return '—';
  const [y, m, d] = s.slice(0, 10).split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
function esc(s) {
  if (!s) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function renderCard(t) {
  const ratingHtml = t.avg_overall_rating != null
    ? `<span class="stars">★</span> ${fmtNum(t.avg_overall_rating, 1)}`
    : '<span style="color:var(--text-muted);font-size:.78rem;">unrated</span>';
  return `
  <div class="card${t.id === currentTrailId ? ' selected' : ''}" data-trail="${t.id}">
    <div class="card-header">
      <div class="card-title"><a class="trail-link" href="#/trail/${t.id}">${esc(t.name)}</a></div>
      ${t.tags.length ? `<div class="tags">${renderTags(t.tags)}</div>` : ''}
    </div>
    <div class="card-meta">
      <div class="meta-item"><span class="icon">📏</span><strong>${fmtNum(t.distance_km, 1, ' km')}</strong></div>
      <div class="meta-item"><span class="icon">⏱</span><strong>${fmtDur(t.hike_duration_min)}</strong></div>
      <div class="meta-item"><span class="icon">⛰</span><strong>${fmtNum(t.elevation_gain_m, 0, ' m')}</strong></div>
      <div class="meta-item"><span class="icon">🚗</span><strong>${fmtNum(t.drive_time_min, 0, ' min')}</strong></div>
      ${t.shade_pct != null ? `<div class="meta-item" title="Shade at midday in summer"><span class="icon">🌳</span><strong>${t.shade_pct} % shade</strong></div>` : ''}
      ${t.last_executed_on ? `<div class="meta-item"><span class="icon">📅</span><strong>${fmtDate(t.last_executed_on)}</strong></div>` : ''}
    </div>
    <div class="card-footer">
      <div class="rating">${ratingHtml}</div>
      <div class="card-actions">
        ${t.url ? `<a href="${esc(t.url)}" target="_blank" class="btn-icon" title="Trail page">🔗</a>` : ''}
        ${t.garmin_course_url ? `<a href="${esc(t.garmin_course_url)}" target="_blank" class="btn-icon" title="Garmin course">⌚</a>` : ''}
        ${hasTrack.has(t.id) ? `<button class="btn-icon" onclick="saveGpx(${t.id})" title="Get GPX file" aria-label="Get GPX file">GPX</button>` : ''}
      </div>
    </div>
  </div>`;
}

function renderRow(t) {
  const rating = t.avg_overall_rating != null
    ? `<span class="star">★</span> ${fmtNum(t.avg_overall_rating, 1)}`
    : '<span style="color:var(--text-muted)">—</span>';
  const badge = t.tags.length ? `<div class="tags small">${renderTags(t.tags)}</div>` : '';
  return `
    <tr class="${t.id === currentTrailId ? 'selected' : ''}" data-trail="${t.id}">
      <td class="name-cell"><a class="trail-link" href="#/trail/${t.id}">${esc(t.name)}</a>${badge}</td>
      <td class="num${t.distance_km == null ? ' muted' : ''}">${fmtNum(t.distance_km, 1)}</td>
      <td class="num${t.hike_duration_min == null ? ' muted' : ''}">${fmtDur(t.hike_duration_min)}</td>
      <td class="num${t.elevation_gain_m == null ? ' muted' : ''}">${fmtNum(t.elevation_gain_m, 0)}</td>
      <td class="num${t.drive_time_min == null ? ' muted' : ''}">${fmtNum(t.drive_time_min, 0)}</td>
      <td class="num${t.shade_pct == null ? ' muted' : ''}">${fmtNum(t.shade_pct, 0, ' %')}</td>
      <td class="num${t.last_executed_on == null ? ' muted' : ''}">${fmtDate(t.last_executed_on)}</td>
      <td class="num">${rating}</td>
      <td>
        <div class="row-actions">
          ${t.url ? `<a href="${esc(t.url)}" target="_blank" class="btn-icon" title="Trail page">🔗</a>` : ''}
          ${t.garmin_course_url ? `<a href="${esc(t.garmin_course_url)}" target="_blank" class="btn-icon" title="Garmin course">⌚</a>` : ''}
          ${hasTrack.has(t.id) ? `<button class="btn-icon" onclick="saveGpx(${t.id})" title="Get GPX file" aria-label="Get GPX file">GPX</button>` : ''}
        </div>
      </td>
    </tr>`;
}

// ── Filters ────────────────────────────────────────────────────────────────
function debouncedLoad() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(loadTrails, 350);
}

FILTER_FIELDS.forEach(id => document.getElementById(id).addEventListener('input', debouncedLoad));

document.querySelectorAll('.toggle-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    setHiked(btn.dataset.val);
    loadTrails();
  });
});

function resetFilters() {
  FILTER_FIELDS.forEach(id => { document.getElementById(id).value = ''; });
  setHiked('');
  filterTags.clear();
  renderTagFilter();
  loadTrails();
}

// ── Modal helpers ──────────────────────────────────────────────────────────
function closeModal(id) { document.getElementById(id).classList.remove('open'); }
document.querySelectorAll('.overlay').forEach(el =>
  el.addEventListener('click', e => { if (e.target === el) el.classList.remove('open'); })
);

// ── Add / Edit trail ───────────────────────────────────────────────────────
let editingTrailId = null;
const formTags = createTagEditor(document.getElementById('formTags'));

function openAddTrail() {
  editingTrailId = null;
  document.getElementById('trailModalTitle').textContent = 'Add trail';
  document.getElementById('trailForm').reset();
  formTags.set([]);
  document.getElementById('trailModal').classList.add('open');
}

function editCurrentTrail() {
  api('GET', `/api/trails/${currentTrailId}`).then(t => {
    editingTrailId = t.id;
    document.getElementById('trailModalTitle').textContent = 'Edit trail';
    const form = document.getElementById('trailForm');
    ['name','activity_type','distance_km','hike_duration_min',
     'elevation_gain_m','elevation_loss_m','drive_distance_km','drive_time_min',
     'url','gpx_url','garmin_course_url','description'].forEach(f => {
      const el = form.elements[f];
      if (el) el.value = t[f] ?? '';
    });
    formTags.set(t.tags);
    document.getElementById('trailModal').classList.add('open');
  });
}

async function submitTrailForm(e) {
  e.preventDefault();
  const fd = new FormData(e.target);
  const body = {};
  for (const [k, v] of fd.entries()) {
    if (v === '') body[k] = null;
    else if (['distance_km','hike_duration_min','drive_distance_km','drive_time_min'].includes(k)) body[k] = parseFloat(v);
    else if (['elevation_gain_m','elevation_loss_m'].includes(k)) body[k] = parseInt(v, 10);
    else body[k] = v;
  }
  body.tags = formTags.get();
  try {
    if (editingTrailId) {
      if (body.name !== undefined) { body.new_name = body.name; delete body.name; }
      await api('PATCH', `/api/trails/${editingTrailId}`, body);
      toast('Trail updated ✓');
    } else {
      const trail = await api('POST', '/api/trails', body);
      toast('Trail added ✓');
      openTrail(trail.id);
    }
    closeModal('trailModal');
    if (editingTrailId && editingTrailId === currentTrailId) { loadTrail(); loadTrack(); }
    loadTrails(); loadStats(); loadTags();
  } catch (err) { toast(err.message, true); }
}

// ── Excel / CSV export ────────────────────────────────────────────────────
async function exportExcel() {
  try {
    const data = await api('GET', '/api/trails?' + buildParams().toString().replace('limit=500', 'limit=1000'));
    if (!data.items.length) { toast('No trails to export', true); return; }

    const headers = ['Name', 'Tags', 'Activity', 'Distance (km)', 'Duration (min)', 'Elevation gain (m)', 'Elevation loss (m)', 'Drive distance (km)', 'Drive time (min)', 'Shade (%)', 'Last Hiked', 'Rating', 'Trail URL', 'GPX URL', 'Garmin URL'];

    function csvCell(v) {
      if (v == null || v === '') return '';
      const s = String(v);
      if (s.includes(',') || s.includes('"') || s.includes('\n')) return '"' + s.replace(/"/g, '""') + '"';
      return s;
    }

    const rows = data.items.map(t => [
      t.name,
      t.tags.join(', '),
      t.activity_type ?? '',
      t.distance_km ?? '',
      t.hike_duration_min ?? '',
      t.elevation_gain_m ?? '',
      t.elevation_loss_m ?? '',
      t.drive_distance_km ?? '',
      t.drive_time_min ?? '',
      t.shade_pct ?? '',
      t.last_executed_on ?? '',
      t.avg_overall_rating != null ? Number(t.avg_overall_rating).toFixed(1) : '',
      t.url ?? '',
      t.gpx_url ?? '',
      t.garmin_course_url ?? '',
    ].map(csvCell).join(','));

    const csv = '﻿' + [headers.map(csvCell).join(','), ...rows].join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `trailbear-export-${new Date().toISOString().slice(0,10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast(`Exported ${data.items.length} trails ✓`);
  } catch(e) { toast(e.message, true); }
}

// ── Boot ──────────────────────────────────────────────────────────────────
loadStats();
restoreFilters();
loadTags();
setView(viewMode);   // also loads the trails
showRoute();
