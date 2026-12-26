// The trail view: one trail with its map, hikes and actions.
// Uses the helpers in app.js (api, toast, esc, fmt…, createMap, loadTrails).

let currentTrailId = null;
let currentTrail = null;
let currentTrack = null;
let currentHikes = [];      // each with its impressions, newest first
let editingTags = false;
let editingHike = null;     // null, 'new' or the id of a hike
let trackMap = null, trackLayer = null, mapExpanded = false;

const $ = id => document.getElementById(id);
const isTouch = matchMedia('(pointer: coarse)').matches;

const ICONS = {
  back: '<path d="M15 5l-7 7 7 7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  expand: '<path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/>',
  collapse: '<path d="M20 10h-6V4M14 10l7-7M4 14h6v6M10 14l-7 7"/>',
  more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
  gpx: '<path d="M12 4v11M7 10.5l5 5 5-5M5 20h14"/>',
  share: '<path d="M12 15V4M8 7.5L12 3.5l4 4M6 11H5v9h14v-9h-1"/>',
  navigate: '<path d="M20 4L4 11l7 2 2 7z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16zM13 7l4 4"/>',
  refresh: '<path d="M20 11a8 8 0 10-2.3 6.3M20 5v6h-6"/>',
  upload: '<path d="M12 16V5M7 9.5l5-5 5 5M5 20h14"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  link: '<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>',
};
const icon = name => `<svg class="icon-svg" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

$('tvClose').innerHTML = `<span class="only-phone">${icon('back')}</span><span class="only-desktop">${icon('close')}</span>`;
$('tvExpand').innerHTML = icon('expand');
$('tvMore').innerHTML = icon('more');

// ── Navigation ─────────────────────────────────────────────────────────────
// Every trail has an address (#/trail/12), so that the back button closes it

function openTrail(id) {
  const url = `#/trail/${id}`;
  // Going from trail to trail keeps one history entry: back returns to the list
  if (currentTrailId) history.replaceState(history.state, '', url);
  else history.pushState({ opened: true }, '', url);
  showRoute();
}

function closeTrail() {
  if (history.state?.opened) { history.back(); return; }   // continues in popstate
  history.replaceState(null, '', location.pathname + location.search);
  showRoute();
}

// The close button leaves the large map first
function leaveTrail() {
  if (mapExpanded) expandMap(false);
  else closeTrail();
}

function showRoute() {
  const match = location.hash.match(/^#\/trail\/(\d+)$/);
  const id = match ? Number(match[1]) : null;
  if (id === currentTrailId) return;
  currentTrailId = id;
  currentTrail = currentTrack = editingHike = null;
  currentHikes = [];
  editingTags = false;
  toggleMenu(false);
  expandMap(false);
  $('trailView').hidden = !id;
  document.body.classList.toggle('trail-open', !!id);
  document.querySelectorAll('.card, .trail-table tbody tr').forEach(el =>
    el.classList.toggle('selected', Number(el.dataset.trail) === id));
  if (!id) return;
  $('trailView').scrollTop = 0;
  ['tvInfo', 'tvHikes', 'tvAbout'].forEach(section => { $(section).innerHTML = ''; });
  renderProfile(null);
  loadTrail();
  loadTrack();
}
window.addEventListener('popstate', showRoute);

document.addEventListener('click', e => {
  if (!e.target.closest('#tvMore, #tvMenu')) toggleMenu(false);
  const item = e.target.closest('[data-trail]');
  if (!item || e.target.closest('button, a:not(.trail-link)')) return;
  if (e.ctrlKey || e.metaKey || e.shiftKey) return;   // let the browser open a new tab
  e.preventDefault();
  openTrail(Number(item.dataset.trail));
});

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !currentTrailId) return;
  if (document.querySelector('.overlay.open')) return;
  if (!$('tvMenu').hidden) toggleMenu(false);
  else leaveTrail();
});

// Past the map, the floating buttons become a bar with the trail's name
$('trailView').addEventListener('scroll', () => {
  $('trailView').classList.toggle('scrolled', $('trailView').scrollTop > $('tvInfo').offsetTop - 40);
}, { passive: true });

// ── Data ───────────────────────────────────────────────────────────────────

let trailRequest = 0;

async function loadTrail() {
  const id = currentTrailId, request = ++trailRequest;
  try {
    const [trail, hikes, impressions] = await Promise.all([
      api('GET', `/api/trails/${id}`),
      api('GET', `/api/trails/${id}/executions?limit=200`),
      api('GET', `/api/trails/${id}/impressions?limit=200`),
    ]);
    // Another trail was opened, or newer data was requested meanwhile
    if (id !== currentTrailId || request !== trailRequest) return;
    currentTrail = trail;
    currentHikes = hikes.items.map(hike => ({
      ...hike, impressions: impressions.items.filter(i => i.execution_id === hike.id),
    }));
    renderInfo();
    renderHikes();
  } catch (e) {
    if (id !== currentTrailId || request !== trailRequest) return;
    toast(e.message, true);
    closeTrail();
  }
}

// Runs a track request and shows the result
async function withTrack(message, request) {
  const id = currentTrailId;
  currentTrack = null;
  showTrackMessage(message);
  try {
    const track = await request(id);
    if (id === currentTrailId) renderTrack(track);
    return track;
  } catch (e) {
    if (id === currentTrailId) showTrackMessage(e.message);
    return null;
  }
}

function loadTrack() {
  return withTrack('Loading track…', async id => {
    const track = await api('GET', `/api/trails/${id}/track`);
    if (track.status !== 'pending') return track;
    const fetched = await api('POST', `/api/trails/${id}/track/refresh`);
    if (id === currentTrailId) loadTrail();   // the track may have filled empty fields
    loadTrails();
    return fetched;
  });
}

// ── Track and map ──────────────────────────────────────────────────────────

function showTrackMessage(text, canUpload = false) {
  $('trackMessage').innerHTML = text
    ? `<p>${esc(text)}</p>${canUpload ? `<button class="btn-secondary" onclick="pickGpx()">Upload GPX</button>` : ''}` : '';
  $('trackMessage').hidden = !text;
  $('trackMap').hidden = !!text;
  $('tvExpand').hidden = !!text;
}

function renderTrack(track, fit = true) {
  currentTrack = track;
  if (currentTrail) renderInfo();
  if (!track.segments.length) {
    renderProfile(null);
    showTrackMessage(track.error ? `No track found. ${track.error}.` : 'This trail has no GPX link yet.', true);
    return;
  }
  showTrackMessage('');
  if (!trackMap) {
    trackMap = createMap('trackMap', 'bottomright', { zoomSnap: .5 });
    trackMap.on('click', () => { if (!mapExpanded) expandMap(true); });
    // The small map always shows the whole trail
    addGpsTo(trackMap, { position: 'bottomleft', zoom: 16, canFollow: () => mapExpanded });
    expandMap(false);
  }
  trackMap.invalidateSize();
  if (trackLayer) trackLayer.remove();
  const lines = track.segments.map(segment => segment.map(([lat, lon]) => [lat, lon]));
  trackLayer = L.featureGroup([
    L.polyline(lines, { color: '#fff', weight: 7, opacity: .8, interactive: false }),
    ...trackPieces(track).map(piece =>
      L.polyline(piece.points, { color: piece.color, weight: 4, interactive: false })),
    L.circleMarker(lines[0][0], { radius: 8, weight: 3, color: '#fff', fillColor: HIKED_COLOR, fillOpacity: 1 }).bindTooltip('Start'),
  ]).addTo(trackMap);
  // A wide invisible line, because nobody hits a thin one
  const target = L.polyline(lines, { weight: 28, opacity: 0 }).addTo(trackLayer);
  target.on('mousemove', e => showPlace(nearestDistance(e.latlng)));
  if (!isTouch) target.on('mouseout', () => showPlace(null));   // a tap ends with it as well
  target.on('click', e => { if (mapExpanded) showPlace(nearestDistance(e.latlng)); });
  renderProfile(track);
  trackMap.invalidateSize();   // the profile takes some of the height of the large map
  if (fit) fitTrack();
  waitForShade(track);
}

// Cuts the track where shade and sun change. The analysis gives one value per
// piece_m metres along each segment.
function trackPieces(track) {
  const { pieces, piece_m } = track.shade;
  const shadeColor = pct => isShaded(pct) ? SHADE_COLOR : SUN_COLOR;
  if (!pieces) return track.segments.map(s => ({ color: TRACK_COLOR, points: s.map(([lat, lon]) => [lat, lon]) }));
  const result = [];
  track.segments.forEach((segment, s) => {
    const values = pieces[s];
    if (!values?.length) return;
    let walked = 0, current = null;
    const add = (point, color) => {
      if (current?.color !== color) {
        const last = current?.points.at(-1);
        current = { color, points: last ? [last] : [] };
        result.push(current);
      }
      current.points.push(point);
    };
    add(segment[0].slice(0, 2), shadeColor(values[0]));
    for (let i = 1; i < segment.length; i++) {
      const [a, b] = [segment[i - 1], segment[i]];
      const metres = metresBetween(a, b);
      const end = walked + metres;
      while (walked < end) {
        const index = Math.floor(walked / piece_m + 1e-6);
        const next = Math.min((index + 1) * piece_m, end);
        const f = 1 - (end - next) / metres;
        add([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], shadeColor(values[Math.min(index, values.length - 1)]));
        walked = next;
      }
    }
  });
  return result;
}

// The analysis runs in the background, so look again while the trail is open
function waitForShade(track) {
  const id = currentTrailId;
  if (!track.shade || track.shade.pieces || track.shade.error) return;
  setTimeout(async () => {
    if (id !== currentTrailId || currentTrack !== track) return;
    try {
      const update = await api('GET', `/api/trails/${id}/track`);
      if (id !== currentTrailId || currentTrack !== track) return;
      if (update.shade?.pieces || update.shade?.error) { renderTrack(update, false); loadTrails(); }
      else waitForShade(track);
    } catch { waitForShade(track); }
  }, 8000);
}

function fitTrack() {
  trackMap.fitBounds(trackLayer.getBounds(), { paddingTopLeft: [24, 40], paddingBottomRight: [48, 24], animate: false });
}

// The small map lets the page scroll; only the large one takes over the gestures
function expandMap(expanded) {
  mapExpanded = expanded;
  $('trailView').classList.toggle('map-expanded', expanded);
  $('tvExpand').innerHTML = icon(expanded ? 'collapse' : 'expand');
  $('tvExpand').setAttribute('aria-label', expanded ? 'Shrink map' : 'Enlarge map');
  if (!trackMap) return;
  trackMap.scrollWheelZoom[expanded ? 'enable' : 'disable']();
  if (isTouch) trackMap.dragging[expanded ? 'enable' : 'disable']();
  if (expanded) $('trailView').scrollTop = 0;
  showPlace(null);
  trackMap.invalidateSize();
  if (trackLayer && currentTrack) fitTrack();
  gps.views.forEach(view => { if (view.map === trackMap) { view.follow = false; drawGps(view); } });
}

async function refreshTrack() {
  toggleMenu(false);
  if (currentTrack?.uploaded && !confirm('Replace the uploaded track with the one from the trail\'s links?')) return;
  const track = await withTrack('Fetching track…', id => api('POST', `/api/trails/${id}/track/refresh`));
  if (!track) return;
  if (track.error) toast('Could not fetch the track', true);
  else { trackLines = null; toast('Track updated ✓'); loadTrail(); loadTrails(); }
}

function pickGpx() {
  toggleMenu(false);
  $('trackFile').click();
}

async function uploadTrack(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const id = currentTrailId;
  try {
    const r = await fetch(`/api/trails/${id}/track`, {
      method: 'PUT', headers: { 'Content-Type': 'application/gpx+xml' }, body: file,
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.detail || r.statusText);
    toast('Track uploaded ✓');
    trackLines = null;
    if (id === currentTrailId) { renderTrack(data); loadTrail(); }
    loadTrails();
  } catch (e) { toast(e.message, true); }
}

// On phones the share sheet hands the file straight to an app such as Garmin
// Connect. Where files cannot be shared, the GPX is downloaded.
const canShareFiles = isTouch && !!navigator.canShare;

async function saveGpx(id) {
  const url = `/api/trails/${id}/track.gpx`;
  if (canShareFiles) {
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(r.statusText);
      const encoded = r.headers.get('Content-Disposition').split("''")[1];
      const name = decodeURIComponent(encoded).replace(/[\\/:*?"<>|]/g, ' ').trim();
      const file = new File([await r.blob()], name, { type: 'application/gpx+xml' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] });
        return;
      }
    } catch (e) {
      if (e.name === 'AbortError') return;   // the share sheet was closed
    }
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  a.click();
}

// ── Info ───────────────────────────────────────────────────────────────────

function renderInfo() {
  const t = currentTrail, track = currentTrack;
  const ready = !!track?.segments.length;
  const ratings = currentHikes.flatMap(h => h.impressions).map(i => i.overall_rating).filter(r => r != null);
  const rating = ratings.length ? ratings.reduce((a, b) => a + b) / ratings.length : null;
  const stat = (value, label) => `<div><strong>${value}</strong><span>${label}</span></div>`;
  const start = ready ? track.segments[0][0] : null;

  $('tvBarTitle').textContent = t.name;
  $('tvInfo').innerHTML = `
    <h2 class="tv-title">${esc(t.name)}</h2>
    <div class="tv-sub">
      ${t.activity_type !== 'hiking' ? `<span>${esc(t.activity_type)}</span>` : ''}
      ${rating != null ? `<span><span class="stars">★</span> ${fmtNum(rating, 1)}</span>` : ''}
      <span>${currentHikes.length ? `Hiked ${currentHikes.length === 1 ? 'once' : `${currentHikes.length} times`}` : 'Not hiked yet'}</span>
    </div>
    <div class="tags tv-tags">${editingTags ? '' : renderTags(t.tags)}<button class="tag-add" onclick="editTags()" aria-expanded="${editingTags}">${editingTags ? '✓ Done' : t.tags.length ? '＋' : '＋ Tag'}</button></div>
    <div id="tvTagEditor"></div>
    <div class="tv-stats">
      ${stat(fmtNum(t.distance_km, 1, ' km'), 'Distance')}
      ${stat(fmtNum(t.elevation_gain_m, 0, ' m'), 'Ascent')}
      ${stat(fmtDur(t.hike_duration_min), 'Duration')}
      ${stat(fmtDur(t.drive_time_min), 'Drive')}
    </div>
    <div class="tv-actions">
      <button class="tv-action primary" onclick="saveGpx(${t.id})" ${ready ? '' : 'disabled'}>${icon(canShareFiles ? 'share' : 'gpx')}${canShareFiles ? 'Send GPX' : 'Get GPX'}</button>
      ${start
        ? `<a class="tv-action" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${start[0]},${start[1]}">${icon('navigate')}Navigate</a>`
        : `<button class="tv-action" disabled>${icon('navigate')}Navigate</button>`}
      <button class="tv-action" onclick="editHike('new')">${icon('plus')}Log hike</button>
    </div>
    ${renderNotices(track, ready)}`;
  if (editingTags) showTagEditor();

  const link = (label, url) => /^https?:/i.test(url ?? '')
    ? `<a href="${esc(url)}" target="_blank" rel="noopener">${icon('link')}${label}</a>` : '';
  const links = link('Trail page', t.url) + link('Garmin course', t.garmin_course_url);
  const facts = [
    t.elevation_loss_m != null && ['Descent', fmtNum(t.elevation_loss_m, 0, ' m')],
    t.drive_distance_km != null && ['Drive distance', fmtNum(t.drive_distance_km, 1, ' km')],
    ready && ['Track', trackSource(track)],
  ].filter(Boolean);
  $('tvAbout').innerHTML = `
    <h3>About</h3>
    ${t.description ? `<p class="tv-description">${esc(t.description)}</p>` : ''}
    ${links ? `<div class="tv-links">${links}</div>` : ''}
    <dl>${facts.map(([label, value]) => `<dt>${label}</dt><dd>${esc(value)}</dd>`).join('')}</dl>`;
}

function trackSource(track) {
  const date = new Date(track.updated_at.replace(' ', 'T') + 'Z')
    .toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return track.uploaded ? `Uploaded on ${date}` : `From ${new URL(track.source_url).hostname}, ${date}`;
}

function renderNotices(track, ready) {
  if (!ready) return '';
  const notice = (text, button = '') => `<div class="tv-notice"><p>${text}</p>${button}</div>`;
  let html = '';
  if (track.error) {
    html += notice(`The download failed, so this is still the earlier track. ${esc(track.error)}.`);
  } else if (track.replaces_url) {
    html += notice('The trail\'s GPX link did not work, so this track comes from the link on the trail\'s page.',
      '<button class="btn-secondary" onclick="useFoundLink()">Use the working link</button>');
  }
  const figures = s => `<td>${fmtNum(s.distance_km, 1, ' km')}</td><td>↑ ${fmtNum(s.elevation_gain_m, 0, ' m')}</td><td>↓ ${fmtNum(s.elevation_loss_m, 0, ' m')}</td>`;
  const t = currentTrail;
  if (figures(t) !== figures({ ...t, ...trackValues() })) {
    html += notice(`The track and the trail info differ:</p><table><tr><td>Track</td>${figures(track.stats)}</tr><tr><td>Trail info</td>${figures(t)}</tr></table><p>`,
      '<button class="btn-secondary" onclick="applyTrackStats()">Use the track\'s figures</button>');
  }
  return html;
}

// Without the ones that are unknown because the track has no elevation data
function trackValues() {
  return Object.fromEntries(Object.entries(currentTrack.stats).filter(([, v]) => v != null));
}

async function applyTrackStats() {
  try {
    await api('PATCH', `/api/trails/${currentTrailId}`, trackValues());
    toast('Trail info updated ✓');
    loadTrail(); loadTrails();
  } catch (e) { toast(e.message, true); }
}

async function useFoundLink() {
  try {
    await api('PATCH', `/api/trails/${currentTrailId}`, { gpx_url: currentTrack.source_url });
    toast('GPX link updated ✓');
    loadTrail(); loadTrack();
  } catch (e) { toast(e.message, true); }
}

// ── Tags ───────────────────────────────────────────────────────────────────

function editTags() {
  editingTags = !editingTags;
  renderInfo();
}

// Every change is saved at once
function showTagEditor() {
  const id = currentTrailId;
  const editor = createTagEditor($('tvTagEditor'), async tags => {
    try {
      const trail = await api('PATCH', `/api/trails/${id}`, { tags });
      await loadTags();
      if (id === currentTrailId) { currentTrail.tags = trail.tags; renderInfo(); }
      loadTrails();
    } catch (e) { toast(e.message, true); }
  });
  editor.set(currentTrail.tags);
  if (!isTouch) editor.focus();   // the keyboard would cover the suggestions
}

// ── Menu ───────────────────────────────────────────────────────────────────

function toggleMenu(open = $('tvMenu').hidden) {
  $('tvMenu').hidden = !open;
  $('tvMore').setAttribute('aria-expanded', open);
  if (!open) return;
  $('tvMenu').innerHTML = `
    <button onclick="toggleMenu(false); editCurrentTrail()">${icon('edit')}Edit trail</button>
    <button onclick="pickGpx()">${icon('upload')}Upload GPX</button>
    <button onclick="refreshTrack()">${icon('refresh')}Fetch track again</button>
    <button class="danger" onclick="deleteCurrentTrail()">${icon('trash')}Delete trail</button>`;
}

async function deleteCurrentTrail() {
  toggleMenu(false);
  if (!confirm('Delete this trail and all its hikes?')) return;
  try {
    await api('DELETE', `/api/trails/${currentTrailId}`);
    toast('Trail deleted');
    closeTrail();
    loadTrails(); loadStats(); loadTags();
  } catch (e) { toast(e.message, true); }
}

// ── Hikes ──────────────────────────────────────────────────────────────────
// A hike and its impression are shown and edited as one entry

const RATINGS = [1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5];

function renderHikes() {
  $('tvHikes').innerHTML = `
    <h3>My hikes</h3>
    ${editingHike === 'new' ? hikeForm(null) : ''}
    ${currentHikes.map(h => h.id === editingHike ? hikeForm(h) : hikeEntry(h)).join('')}
    ${!currentHikes.length && editingHike !== 'new' ? '<p class="tv-empty">No hikes logged yet.</p>' : ''}`;
}

function hikeEntry(hike) {
  const impression = i => `
    <div class="tv-impression">
      ${i.overall_rating != null ? `<span><span class="stars">★</span> ${fmtNum(i.overall_rating, 1)}</span>` : ''}
      ${i.weather ? `<span>${esc(i.weather)}</span>` : ''}
      ${i.difficulty ? `<span>${esc(i.difficulty)}</span>` : ''}
      ${i.notes ? `<p>${esc(i.notes)}</p>` : ''}
    </div>`;
  return `
    <article class="tv-hike">
      <div class="tv-hike-head">
        <strong>${fmtDate(hike.executed_on)}</strong>
        <button class="tv-small" onclick="editHike(${hike.id})" aria-label="Edit hike">${icon('edit')}</button>
      </div>
      ${hike.impressions.map(impression).join('')}
    </article>`;
}

function hikeForm(hike) {
  const i = hike?.impressions[0] ?? {};
  const now = new Date();
  const today = new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  return `
    <form class="tv-form" onsubmit="saveHike(event)">
      <label>Date<input type="date" name="executed_on" required value="${esc(hike?.executed_on.slice(0, 10) ?? today)}"></label>
      <label>Rating<select name="overall_rating">
        <option value="">No rating</option>
        ${RATINGS.map(r => `<option value="${r}"${r === i.overall_rating ? ' selected' : ''}>★ ${r}</option>`).join('')}
      </select></label>
      <label>Weather<input name="weather" value="${esc(i.weather)}" placeholder="Sunny, 18 °C"></label>
      <label>Difficulty<input name="difficulty" value="${esc(i.difficulty)}" placeholder="Easy"></label>
      <label class="wide">Notes<textarea name="notes" rows="3">${esc(i.notes)}</textarea></label>
      <footer>
        ${hike ? `<button type="button" class="tv-delete" onclick="deleteHike(${hike.id})">Delete hike</button>` : ''}
        <button type="button" class="btn-secondary" onclick="editHike(null)">Cancel</button>
        <button class="btn-primary">Save</button>
      </footer>
    </form>`;
}

function editHike(id) {
  editingHike = id;
  renderHikes();
  if (id) $('tvHikes').querySelector('form').scrollIntoView({ block: 'center', behavior: 'smooth' });
}

async function saveHike(e) {
  e.preventDefault();
  const trailId = currentTrailId;
  const { executed_on, ...fields } = Object.fromEntries(new FormData(e.target));
  const impression = {
    overall_rating: fields.overall_rating ? Number(fields.overall_rating) : null,
    weather: fields.weather.trim() || null,
    difficulty: fields.difficulty.trim() || null,
    notes: fields.notes.trim() || null,
  };
  const hasImpression = Object.values(impression).some(v => v != null);
  let hike = currentHikes.find(h => h.id === editingHike);
  if (currentHikes.some(h => h !== hike && h.executed_on.slice(0, 10) === executed_on)) {
    toast('There already is a hike on that date', true);
    return;
  }
  const button = e.submitter ?? e.target.querySelector('.btn-primary');
  button.disabled = true;
  try {
    if (!hike) hike = { ...await api('POST', `/api/trails/${trailId}/executions`, { executed_on }), impressions: [] };
    else if (hike.executed_on.slice(0, 10) !== executed_on) await api('PATCH', `/api/executions/${hike.id}`, { executed_on });
    const existing = hike.impressions[0];
    if (existing && hasImpression) await api('PATCH', `/api/impressions/${existing.id}`, impression);
    else if (existing) await api('DELETE', `/api/impressions/${existing.id}`);
    else if (hasImpression) await api('POST', `/api/executions/${hike.id}/impressions`, impression);
    toast('Hike saved ✓');
    if (trailId === currentTrailId) editingHike = null;
  } catch (err) {
    toast(err.message, true);
    button.disabled = false;
    return;
  }
  if (trailId === currentTrailId) loadTrail();
  loadTrails(); loadStats();
}

async function deleteHike(id) {
  if (!confirm('Delete this hike and its notes?')) return;
  try {
    await api('DELETE', `/api/executions/${id}`);
    toast('Hike deleted');
    editingHike = null;
    loadTrail(); loadTrails(); loadStats();
  } catch (e) { toast(e.message, true); }
}
