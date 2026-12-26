// Tags: coloured labels, the filter and the editor

let allTags = [];               // [{ tag, count }], the most used first
const filterTags = new Set();   // keys of the tags to filter by

// Same rule as on the server: case and accents make no difference
const tagKey = tag => tag.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[\s,]+/g, ' ').trim();

// Background and text; a tag always gets the same one
const TAG_COLORS = [
  ['#e8f5ee', '#256b44'], ['#e3f0fb', '#1a5f92'], ['#fdeedd', '#8a4b0b'], ['#f1e9fb', '#66409c'],
  ['#fde8ec', '#a02a45'], ['#e2f4f4', '#17676a'], ['#f6f1d3', '#6d5a08'], ['#ececf1', '#4a4f63'],
];
function tagStyle(tag) {
  let hash = 335;   // any number; this one gives neighbours in the list different colours
  for (const c of tagKey(tag)) hash = Math.imul(hash ^ c.codePointAt(0), 16777619) >>> 0;
  const [background, color] = TAG_COLORS[((hash ^ hash >>> 15) >>> 0) % TAG_COLORS.length];
  return `background:${background};color:${color}`;
}
const renderTags = tags => tags.map(tag => `<span class="tag" style="${tagStyle(tag)}">${esc(tag)}</span>`).join('');

async function loadTags() {
  try {
    allTags = (await api('GET', '/api/tags')).items;
  } catch { return; }
  // A tag that no trail has any more cannot be switched off otherwise
  const known = new Set(allTags.map(t => tagKey(t.tag)));
  const gone = [...filterTags].filter(key => !known.has(key));
  gone.forEach(key => filterTags.delete(key));
  renderTagFilter();
  if (gone.length) loadTrails();
}

// ── Filter ─────────────────────────────────────────────────────────────────

function renderTagFilter() {
  const el = document.getElementById('fTags');
  el.closest('.filter-group').hidden = !allTags.length;
  el.replaceChildren(...allTags.map(({ tag, count }) => {
    const button = document.createElement('button');
    const on = filterTags.has(tagKey(tag));
    button.type = 'button';
    button.className = 'tag-choice';
    button.setAttribute('aria-pressed', on);
    if (!on) button.style.cssText = tagStyle(tag);
    button.append(tag, Object.assign(document.createElement('span'), { textContent: count }));
    button.addEventListener('click', () => {
      if (!filterTags.delete(tagKey(tag))) filterTags.add(tagKey(tag));
      renderTagFilter();
      loadTrails();
    });
    return button;
  }));
}

// ── Editor ─────────────────────────────────────────────────────────────────

// Chips that can be removed, a field for new tags, and the known tags to tap.
// Calls onChange with the new list after every change.
function createTagEditor(el, onChange = () => {}) {
  let tags = [];
  el.classList.add('tag-editor');
  el.innerHTML = '<div class="tag-chosen"></div><input type="text" maxlength="40" placeholder="Add a tag…" aria-label="Add a tag" enterkeyhint="done" autocomplete="off"><div class="tag-suggestions"></div>';
  const [chosen, input, suggestions] = el.children;

  const change = next => { tags = next; draw(); onChange(tags); };
  const add = text => {
    const key = tagKey(text);
    input.value = '';
    if (!key || tags.some(t => tagKey(t) === key)) { draw(); return; }
    const known = allTags.find(t => tagKey(t.tag) === key);
    change([...tags, known ? known.tag : text.replace(/[\s,]+/g, ' ').trim()]);
  };
  const button = (tag, label, action) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tag';
    b.style.cssText = tagStyle(tag);
    b.textContent = label;
    b.addEventListener('click', action);
    return b;
  };

  function draw() {
    chosen.replaceChildren(...tags.map(tag => {
      const b = button(tag, `${tag} ✕`, () => change(tags.filter(t => t !== tag)));
      b.setAttribute('aria-label', `Remove ${tag}`);
      return b;
    }));
    const typed = tagKey(input.value);
    const free = allTags.filter(t => !tags.some(own => tagKey(own) === tagKey(t.tag)) && tagKey(t.tag).includes(typed));
    suggestions.replaceChildren(...free.slice(0, 12).map(({ tag }) => button(tag, `+ ${tag}`, () => add(tag))));
  }

  input.addEventListener('input', () => { if (input.value.includes(',')) add(input.value); else draw(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); add(input.value); }
    if (e.key === 'Backspace' && !input.value && tags.length) change(tags.slice(0, -1));
  });
  return {
    set(next) { tags = [...next]; input.value = ''; draw(); },
    // Includes what was typed but not confirmed
    get() { if (input.value.trim()) add(input.value); return tags; },
    focus: () => input.focus(),
  };
}
