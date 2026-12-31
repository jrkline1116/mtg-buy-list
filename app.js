/**
 * Commander Organizer — shared Commander deck wishlist and card finder.
 *
 * Data lives in Supabase (see supabase-setup.sql). Card data and images come
 * from Scryfall, using the static cards.scryfall.io CDN rather than the
 * rate-limited api.scryfall.com redirect endpoint.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CFG = window.CONFIG || {};
const PEOPLE = CFG.PEOPLE || ['Me', 'Friend'];
const DEFAULT_GROUP = 'Purchase next';
const NEW_GROUP = '__new__';
// Groups are stored in the cards.priority column, which used to hold these.
const OLD_PRIORITIES = ['High', 'Medium', 'Low'];
const STATUSES = ['Want', 'Ordered', 'Owned', 'Passed'];

const $ = (sel) => document.querySelector(sel);
const el = {
  title: $('#app-title'),
  tabs: $('#deck-tabs'),
  input: $('#card-input'),
  sugg: $('#suggestions'),
  add: $('#btn-add'),
  cards: $('#cards'),
  empty: $('#empty'),
  totals: $('#totals'),
  status: $('#status-line'),
  whoami: $('#whoami'),
  filterStatus: $('#filter-status'),
  filterWho: $('#filter-who'),
  sortBy: $('#sort-by'),
  detail: $('#detail'),
  menu: $('#menu'),
  menuBtn: $('#btn-menu'),
  commanderLine: $('#commander-line'),
  finder: $('#finder'),
  finderTitle: $('#finder-title'),
  finderSub: $('#finder-sub'),
  finderResults: $('#finder-results'),
  finderClose: $('#finder-close')
};

let db = null;
let decks = [];
let cards = [];
let activeDeck = localStorage.getItem('deck') || null;
let me = localStorage.getItem('me') || PEOPLE[0];

// ------------------------------------------------------------- utilities

function say(msg, isError) {
  el.status.textContent = msg || '';
  el.status.classList.toggle('error', !!isError);
}

function money(n) {
  if (n === null || n === undefined || n === '') return '—';
  return '$' + Number(n).toFixed(2);
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// ------------------------------------------------- archive and groups

/** Archiving keeps the old status ("Archived:Owned") so it can be restored. */
const isArchived = (c) => /^Archived/.test(c.status || '');
const statusOf = (c) => (c.status || 'Want').replace(/^Archived:?/, '') || 'Want';
const isToBuy = (c) => !isArchived(c) && statusOf(c) === 'Want';
const groupOf = (c) => (c.priority && !OLD_PRIORITIES.includes(c.priority) ? c.priority : '');
const sumPrice = (list) => list.reduce((t, c) => t + (Number(c.price) || 0), 0);
const plural = (n) => `${n} card${n === 1 ? '' : 's'}`;

let activeGroup = null;          // when set, show this group across every deck
const selected = new Set();      // ids of ticked cards, kept across decks

function groupNames() {
  const used = new Set(cards.filter((c) => !isArchived(c)).map(groupOf).filter(Boolean));
  used.delete(DEFAULT_GROUP);
  return [DEFAULT_GROUP, ...[...used].sort((a, b) => a.localeCompare(b))];
}

/** Turns a group menu's value into a name; asks when "New group…" was chosen. */
function resolveGroup(value) {
  if (value !== NEW_GROUP) return value || null;
  const name = (prompt('Name for the new group:') || '').trim();
  if (!name) return undefined;
  if (OLD_PRIORITIES.some((p) => p.toLowerCase() === name.toLowerCase())) {
    say(`"${name}" can't be a group name. Try something like "${name} priority".`, true);
    return undefined;
  }
  return groupNames().find((g) => g.toLowerCase() === name.toLowerCase()) || name;
}

// --------------------------------------------------------------- scryfall

const SCRY = 'https://api.scryfall.com';

async function scryfallAutocomplete(q) {
  const res = await fetch(`${SCRY}/cards/autocomplete?q=${encodeURIComponent(q)}`);
  if (!res.ok) return [];
  const json = await res.json();
  return json.data || [];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * fetch() that waits and retries when Scryfall rate-limits (429) or hiccups
 * (5xx), instead of failing on the first refusal. Returns the final response.
 */
async function scryFetch(url, opts) {
  let wait = 1000;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, opts);
    if (res.status !== 429 && res.status < 500) return res;
    if (attempt >= 5) return res;
    const after = Number(res.headers.get('Retry-After'));
    await sleep(after ? after * 1000 : wait);
    wait *= 2;
  }
}

async function scryfallNamed(name) {
  let res = await scryFetch(`${SCRY}/cards/named?exact=${encodeURIComponent(name)}`);
  if (res.status === 404) {
    res = await scryFetch(`${SCRY}/cards/named?fuzzy=${encodeURIComponent(name)}`);
  }
  if (res.status === 429) throw new Error('Scryfall is busy — try again in a minute.');
  if (!res.ok) throw new Error(`Scryfall could not find "${name}".`);
  return res.json();
}

/**
 * Batched lookup, 75 per request. Each identifier is either { id } or
 * { name }. One request covers a whole deck, so this is far gentler on
 * Scryfall's rate limit than looking cards up one at a time.
 */
async function scryfallCollection(identifiers) {
  const out = [];
  for (let i = 0; i < identifiers.length; i += 75) {
    const chunk = identifiers.slice(i, i + 75);
    const res = await scryFetch(`${SCRY}/cards/collection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiers: chunk })
    });
    if (!res.ok) throw new Error(`Scryfall returned ${res.status}.`);
    const json = await res.json();
    out.push(...(json.data || []));
    await sleep(150);
  }
  return out;
}

function faceOf(card) {
  if (card.image_uris) return card;
  if (card.card_faces && card.card_faces.length) return card.card_faces[0];
  return card;
}

/** Flattens a Scryfall card into the columns this app stores. */
function toRow(card) {
  const face = faceOf(card);
  let oracle = card.oracle_text || '';
  if (!oracle && card.card_faces) {
    oracle = card.card_faces
      .map((f) => (f.name ? f.name + ' — ' : '') + (f.oracle_text || ''))
      .join('\n\n');
  }
  if (card.power && card.toughness) oracle += `\n[${card.power}/${card.toughness}]`;
  if (card.loyalty) oracle += `\n[loyalty ${card.loyalty}]`;

  return {
    name: card.name,
    scryfall_id: card.id,
    scryfall_url: card.scryfall_uri,
    image_small: (face.image_uris && face.image_uris.small) || null,
    image_normal: (face.image_uris && face.image_uris.normal) || null,
    mana_cost: card.mana_cost || (face.mana_cost || ''),
    type_line: card.type_line || face.type_line || '',
    oracle_text: oracle,
    price: card.prices && card.prices.usd ? Number(card.prices.usd) : null,
    price_checked: new Date().toISOString()
  };
}

// --------------------------------------------------------------- loading

async function loadAll() {
  const [{ data: d, error: de }, { data: c, error: ce }] = await Promise.all([
    db.from('decks').select('*').order('sort_order').order('name'),
    db.from('cards').select('*')
  ]);
  if (de) throw de;
  if (ce) throw ce;

  decks = d || [];
  cards = c || [];
  const ids = new Set(cards.map((x) => x.id));
  selected.forEach((id) => { if (!ids.has(id)) selected.delete(id); });

  if (!decks.length) {
    el.tabs.innerHTML = '';
    say('No decks yet — open the ⋯ menu and import the list, or add a deck.');
  }
  if (!activeDeck || !decks.some((x) => x.name === activeDeck)) {
    activeDeck = decks.length ? decks[0].name : null;
  }
  render();
  backfillMissing();
}

// -------------------------------------------------------------- rendering

function render() {
  renderTabs();
  renderCards();
  renderCommander();
}

let deckSort = (() => { try { return localStorage.getItem('deckSort') || 'name'; } catch { return 'name'; } })();

/** Decks in the order chosen in the "Sort decks" menu. Ties fall back to A–Z. */
function sortedDecks() {
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  const cmdrName = (d) => (commanders[d.name] && commanders[d.name].name) || d.commander || d.name;
  const deckCards = (d) => cards.filter((c) => c.deck === d.name && !isArchived(c));
  const toSpend = (d) => sumPrice(deckCards(d).filter(isToBuy));
  const list = decks.slice();
  switch (deckSort) {
    case 'commander':
      return list.sort((a, b) => cmdrName(a).localeCompare(cmdrName(b), undefined, { sensitivity: 'base' }) || byName(a, b));
    case 'count':
      return list.sort((a, b) => deckCards(b).length - deckCards(a).length || byName(a, b));
    case 'cost':
      return list.sort((a, b) => toSpend(b) - toSpend(a) || byName(a, b));
    case 'added':
      return list;   // already in sort_order from the database
    default:
      return list.sort(byName);
  }
}

function renderTabs() {
  el.tabs.innerHTML = '';
  sortedDecks().forEach((deck) => {
    const n = cards.filter((c) => c.deck === deck.name && !isArchived(c)).length;
    const current = !activeGroup && deck.name === activeDeck;
    const b = document.createElement('button');
    b.className = 'deck-tab';
    b.setAttribute('aria-current', String(current));
    b.innerHTML = `${escapeHtml(deck.name)}${n ? ` <span class="count">${n}</span>` : ''}`;
    b.onclick = () => {
      if (activeDeck !== deck.name) { el.finder.hidden = true; say(''); }
      activeDeck = deck.name;
      activeGroup = null;
      localStorage.setItem('deck', activeDeck);
      render();
    };
    el.tabs.appendChild(b);
    if (current) {
      const x = document.createElement('button');
      x.className = 'deck-remove';
      x.textContent = '×';
      x.title = `Remove the ${deck.name} deck`;
      x.setAttribute('aria-label', x.title);
      x.onclick = deleteDeck;
      el.tabs.appendChild(x);
    }
  });
}

// ------------------------------------------------------ my own order

/**
 * Cards are ordered by a number: cards.position inside a deck, and
 * cards.group_position inside a group, so the two orders are independent.
 * If the database lacks those columns (see supabase-setup.sql) the order is
 * kept on this device instead.
 */
let localOrder = {};
try { localOrder = JSON.parse(localStorage.getItem('cardOrder') || '{}'); } catch { /* storage off */ }

const orderField = () => (activeGroup ? 'group_position' : 'position');
const orderOf = (c) => c[orderField()] ?? localOrder[`${orderField()}:${c.id}`] ?? null;

/** Cards never placed by hand come first, newest first. */
function byMyOrder(a, b) {
  const x = orderOf(a), y = orderOf(b);
  if (x === null && y === null) return new Date(b.created_at) - new Date(a.created_at);
  if (x === null) return -1;
  if (y === null) return 1;
  return x - y;
}

/** Saves a move, given the ids on screen in their new order. */
async function saveOrder(movedId, shownIds) {
  const field = orderField();
  const moved = cards.find((c) => c.id === movedId);
  if (!moved) { render(); return; }
  // Place it in the full list too, so cards hidden by a filter keep their spots.
  const all = cards
    .filter((c) => (activeGroup ? groupOf(c) === activeGroup : c.deck === activeDeck) && c.id !== movedId)
    .sort(byMyOrder);
  const at = shownIds.indexOf(movedId);
  const prev = all.findIndex((c) => c.id === shownIds[at - 1]);
  const next = all.findIndex((c) => c.id === shownIds[at + 1]);
  const spot = prev >= 0 ? prev + 1 : Math.max(next, 0);
  all.splice(spot, 0, moved);

  // Usually only the moved card changes: give it a number between its neighbours.
  const before = all[spot - 1], after = all[spot + 1];
  const numbered = all.every((c) => c === moved || typeof c[field] === 'number');
  const lo = before ? before[field] : (after ? after[field] - 2 : 0);
  const hi = after ? after[field] : lo + 2;
  const changes = numbered && hi - lo > 1e-6
    ? [[moved, (lo + hi) / 2]]
    : all.map((c, i) => [c, i + 1]);

  if (!(field in moved)) {
    changes.forEach(([c, n]) => { localOrder[`${field}:${c.id}`] = n; });
    try { localStorage.setItem('cardOrder', JSON.stringify(localOrder)); } catch { /* storage off */ }
    renderCards();
    say('Order saved on this device only. To share it, run the two new lines at the end of supabase-setup.sql.');
    return;
  }
  changes.forEach(([c, n]) => { c[field] = n; });
  renderCards();
  const results = await Promise.all(changes.map(([c, n]) =>
    db.from('cards').update({ [field]: n }).eq('id', c.id)));
  const failed = results.find((r) => r.error);
  if (failed) { say(`Couldn't save the order: ${failed.error.message}`, true); await loadAll(); }
}

let drag = null;             // the drag in progress, if any
let reloadAfterDrag = false;

/** Drag by the picture: straight away with a mouse, after a short hold on touch. */
function makeDraggable(node, art, id) {
  art.oncontextmenu = (e) => { if (e.pointerType !== 'mouse') e.preventDefault(); };
  art.onkeydown = (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step || !e.shiftKey) return;
    e.preventDefault();
    const ids = visibleCards().map((c) => c.id);
    const from = ids.indexOf(id), to = from + step;
    if (to < 0 || to >= ids.length) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    saveOrder(id, ids);
    const again = el.cards.children[to];
    if (again) again.querySelector('.art').focus();
  };
  art.onpointerdown = (e) => {
    if (drag || e.button !== 0 || !e.isPrimary) return;
    const touch = e.pointerType !== 'mouse';
    const start = { x: e.clientX, y: e.clientY };
    let timer = null;
    const stopWaiting = () => {
      clearTimeout(timer);
      window.removeEventListener('pointermove', waiting);
      window.removeEventListener('pointerup', stopWaiting);
      window.removeEventListener('pointercancel', stopWaiting);
    };
    const begin = () => { stopWaiting(); startDrag(node, id, start, touch); };
    const waiting = (m) => {
      const far = Math.hypot(m.clientX - start.x, m.clientY - start.y) > 8;
      if (far) { if (touch) stopWaiting(); else begin(); }   // on touch, moving first means scrolling
    };
    window.addEventListener('pointermove', waiting);
    window.addEventListener('pointerup', stopWaiting);
    window.addEventListener('pointercancel', stopWaiting);
    if (touch) timer = setTimeout(begin, 350);
  };
}

function startDrag(node, id, at, touch) {
  if (!node.isConnected) return;            // the list redrew while waiting
  const nodes = [...el.cards.children];
  const box = node.getBoundingClientRect();
  const ghost = node.cloneNode(true);
  ghost.className = 'card drag-ghost';
  ghost.style.width = `${box.width}px`;
  document.body.appendChild(ghost);
  node.classList.add('drag-source');
  document.body.classList.add('dragging');
  if (touch && navigator.vibrate) navigator.vibrate(15);

  // Cards shift using CSS order; the page itself is redrawn only on drop.
  drag = { x: at.x, y: at.y };
  const order = nodes.slice();
  const from = order.indexOf(node);
  const paint = () => {
    ghost.style.transform = `translate(${drag.x - (at.x - box.left)}px, ${drag.y - (at.y - box.top)}px) scale(1.03)`;
    const over = nodes.find((n) => {
      if (n === node) return false;
      const r = n.getBoundingClientRect();
      return drag.x >= r.left && drag.x <= r.right && drag.y >= r.top && drag.y <= r.bottom;
    });
    if (over) {
      const to = order.indexOf(over);
      order.splice(order.indexOf(node), 1);
      order.splice(to, 0, node);
      order.forEach((n, i) => { n.style.order = i; });
    }
  };
  let frame = 0;
  const loop = () => {                      // scroll when held near an edge
    const top = document.querySelector('.topbar').offsetHeight + 50;
    const bottom = window.innerHeight - 90;
    const speed = drag.y < top ? (drag.y - top) / 6 : drag.y > bottom ? (drag.y - bottom) / 6 : 0;
    if (speed) { window.scrollBy(0, Math.max(-16, Math.min(16, speed))); paint(); }
    frame = requestAnimationFrame(loop);
  };
  const move = (e) => { if (e.isPrimary) { drag.x = e.clientX; drag.y = e.clientY; paint(); } };
  const noScroll = (e) => e.preventDefault();
  const eatClick = (e) => { e.stopPropagation(); e.preventDefault(); };
  const finish = (save) => {
    cancelAnimationFrame(frame);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', drop);
    window.removeEventListener('pointercancel', cancel);
    window.removeEventListener('keydown', esc);
    window.removeEventListener('touchmove', noScroll);
    setTimeout(() => window.removeEventListener('click', eatClick, true), 50);
    ghost.remove();
    document.body.classList.remove('dragging');
    drag = null;
    const ids = order.map((n) => n.dataset.id);
    if (save && order.indexOf(node) !== from) saveOrder(id, ids);
    else renderCards();
    if (reloadAfterDrag) { reloadAfterDrag = false; liveReload(); }
  };
  const drop = () => finish(true);
  const cancel = () => finish(false);
  const esc = (e) => { if (e.key === 'Escape') finish(false); };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', drop);
  window.addEventListener('pointercancel', cancel);
  window.addEventListener('keydown', esc);
  window.addEventListener('touchmove', noScroll, { passive: false });
  window.addEventListener('click', eatClick, true);
  paint();
  frame = requestAnimationFrame(loop);
}

/** Someone changed something: reload once things settle, never mid-drag. */
const liveReload = debounce(() => {
  if (drag) { reloadAfterDrag = true; return; }
  loadAll().catch((err) => say(err.message || String(err), true));
}, 300);

function visibleCards() {
  let list = cards.filter((c) => (activeGroup ? groupOf(c) === activeGroup : c.deck === activeDeck));

  const fs = el.filterStatus.value;
  const fw = el.filterWho.value;
  if (fs === 'Archived') list = list.filter(isArchived);
  else list = list.filter((c) => !isArchived(c) && (!fs || statusOf(c) === fs));
  if (fw) list = list.filter((c) => c.who === fw);

  const sort = el.sortBy.value;
  list.sort((a, b) => {
    switch (sort) {
      case 'custom': return byMyOrder(a, b);
      case 'name': return a.name.localeCompare(b.name);
      case 'price-desc': return (b.price || 0) - (a.price || 0);
      case 'price-asc': return (a.price || 0) - (b.price || 0);
      default:
        return new Date(b.created_at) - new Date(a.created_at);
    }
  });
  return list;
}

function renderCards() {
  const list = visibleCards();
  el.cards.innerHTML = '';
  el.empty.hidden = list.length > 0;

  list.forEach((c) => el.cards.appendChild(cardNode(c)));

  document.getElementById('empty-hint').textContent =
    el.filterStatus.value || el.filterWho.value ? 'Nothing matches the filters above.'
      : activeGroup ? 'Tick some cards in a deck, then choose this group.'
        : 'Type a card name above to start the list for this deck.';

  const scope = cards.filter((x) => (activeGroup ? groupOf(x) === activeGroup : x.deck === activeDeck));
  const open = scope.filter(isToBuy);
  el.totals.innerHTML =
    `${open.length} still to buy · <strong>${money(sumPrice(open))}</strong>`;

  document.getElementById('drag-hint').hidden = el.sortBy.value !== 'custom' || list.length < 2;
  document.body.classList.toggle('group-view', !!activeGroup);
  renderGroups();
  renderSelection();
}

/** One chip per group, with its count and total across every deck. */
function renderGroups() {
  const row = document.getElementById('group-row');
  row.innerHTML = '';
  groupNames().forEach((g) => {
    const list = cards.filter((c) => !isArchived(c) && groupOf(c) === g);
    if (!list.length && g !== activeGroup) return;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'group-chip';
    b.setAttribute('aria-pressed', String(g === activeGroup));
    b.innerHTML = `${escapeHtml(g)} <span>${list.length} · ${money(sumPrice(list))}</span>`;
    b.onclick = () => {
      activeGroup = activeGroup === g ? null : g;
      el.finder.hidden = true;
      say('');
      render();
    };
    row.appendChild(b);
  });
}

function groupOptions(current, blank) {
  return `<option value="">${blank}</option>` +
    groupNames().map((g) => `<option value="${escapeHtml(g)}" ${g === current ? 'selected' : ''}>${escapeHtml(g)}</option>`).join('') +
    `<option value="${NEW_GROUP}">New group…</option>`;
}

/** The bar at the bottom: running total of everything ticked, in any deck. */
function renderSelection() {
  const list = cards.filter((c) => selected.has(c.id));
  const bar = document.getElementById('select-bar');
  bar.hidden = !list.length;
  document.body.classList.toggle('selecting', !!list.length);
  if (!list.length) return;
  const nDecks = new Set(list.map((c) => c.deck)).size;
  const unpriced = list.filter((c) => c.price === null || c.price === undefined).length;
  document.getElementById('select-count').textContent =
    `${plural(list.length)}${nDecks > 1 ? ` from ${nDecks} decks` : ''} ·`;
  document.getElementById('select-total').textContent = money(sumPrice(list));
  document.getElementById('select-note').textContent = unpriced ? `(${unpriced} with no price)` : '';
  document.getElementById('select-group').innerHTML =
    '<option value="" disabled selected>Group…</option>' +
    groupNames().map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('') +
    `<option value="${NEW_GROUP}">New group…</option><option value="__none__">Take out of group</option>`;
  document.getElementById('select-archive').textContent = list.every(isArchived) ? 'Restore' : 'Archive';
}

function cardNode(c) {
  const node = document.createElement('article');
  node.className = 'card' + (selected.has(c.id) ? ' selected' : '');
  node.dataset.id = c.id;

  const tick = document.createElement('label');
  tick.className = 'tick';
  tick.innerHTML = `<input type="checkbox" ${selected.has(c.id) ? 'checked' : ''} aria-label="Select ${escapeHtml(c.name)}">`;
  tick.firstChild.onchange = (e) => {
    if (e.target.checked) selected.add(c.id); else selected.delete(c.id);
    node.classList.toggle('selected', e.target.checked);
    renderSelection();
  };

  const art = document.createElement('button');
  art.className = 'art';
  art.type = 'button';
  art.title = 'View card';
  art.innerHTML = c.image_small
    ? `<img loading="lazy" draggable="false" alt="${escapeHtml(c.name)}" src="${escapeHtml(c.image_small)}">`
    : '';
  art.onclick = () => openDetail(c);
  if (el.sortBy.value === 'custom') makeDraggable(node, art, c.id);

  const body = document.createElement('div');
  body.className = 'body';

  const status = statusOf(c);
  const archived = isArchived(c);
  body.innerHTML = `
    <p class="name">${escapeHtml(c.name)}</p>
    ${activeGroup ? `<p class="deck-name">${escapeHtml(c.deck)}</p>` : ''}
    <div class="meta">
      <span class="price">${money(c.price)}</span>
      <span class="badge ${escapeHtml(status)}">${archived ? 'Archived' : escapeHtml(status)}</span>
    </div>
    <div class="row2">
      <select class="sel-who" aria-label="Who wants it">
        <option value="">Who?</option>
        ${PEOPLE.map((p) => `<option ${c.who === p ? 'selected' : ''}>${escapeHtml(p)}</option>`).join('')}
        <option ${c.who === 'Both' ? 'selected' : ''}>Both</option>
      </select>
      <select class="sel-status" aria-label="Status" ${archived ? 'disabled' : ''}>
        ${STATUSES.map((s) => `<option ${status === s ? 'selected' : ''}>${s}</option>`).join('')}
      </select>
    </div>
    <select class="sel-group" aria-label="Group">${groupOptions(groupOf(c), 'No group')}</select>
    <div class="row2">
      <button type="button" class="btn-archive">${archived ? 'Restore' : 'Archive'}</button>
      <button type="button" class="btn-remove">Remove</button>
    </div>
  `;

  body.querySelector('.sel-who').onchange = (e) => patch(c.id, { who: e.target.value || null });
  body.querySelector('.sel-group').onchange = (e) => {
    const g = resolveGroup(e.target.value);
    if (g === undefined) renderCards(); else patch(c.id, { priority: g });
  };
  body.querySelector('.btn-archive').onclick = () => setArchived([c], !archived);
  body.querySelector('.btn-remove').onclick = () => removeCards([c]);
  body.querySelector('.sel-status').onchange = (e) => patch(c.id, { status: e.target.value });

  body.append(tick);
  node.append(art, body);
  return node;
}

function openDetail(c, preview = false) {
  const box = el.detail.querySelector('.detail-body');
  box.innerHTML = `
    ${c.image_normal ? `<img alt="${escapeHtml(c.name)}" src="${escapeHtml(c.image_normal)}">` : ''}
    <h2>${escapeHtml(c.name)}</h2>
    <p class="tl">${escapeHtml(c.type_line || '')} ${c.mana_cost ? '· ' + escapeHtml(c.mana_cost) : ''}</p>
    ${c.oracle_text ? `<div class="oracle">${escapeHtml(c.oracle_text)}</div>` : ''}
    ${preview ? '' : `<textarea placeholder="Notes…">${escapeHtml(c.notes || '')}</textarea>`}
    <div class="detail-actions">
      <a href="${escapeHtml(c.scryfall_url || '#')}" target="_blank" rel="noopener">Open on Scryfall</a>
      ${preview ? '' : '<button type="button" class="delete">Remove</button>'}
    </div>
  `;

  if (preview) { el.detail.showModal(); return; }

  const ta = box.querySelector('textarea');
  ta.onchange = () => patch(c.id, { notes: ta.value });

  box.querySelector('.delete').onclick = async () => {
    if (await removeCards([c])) el.detail.close();
  };

  el.detail.showModal();
}

// ---------------------------------------------------------------- writes

async function patch(id, fields) {
  const row = cards.find((c) => c.id === id);
  if (row) Object.assign(row, fields);     // optimistic
  renderCards();
  const { error } = await db.from('cards').update(fields).eq('id', id);
  if (error) { say(error.message, true); await loadAll(); }
}

/** Same change to many cards at once. Returns true when it saved. */
async function patchMany(list, fields) {
  const ids = list.map((c) => c.id);
  cards.forEach((c) => { if (ids.includes(c.id)) Object.assign(c, fields); });
  const { error } = await db.from('cards').update(fields).in('id', ids);
  if (error) { say(error.message, true); await loadAll(); }
  return !error;
}

async function setArchived(list, archive) {
  // Cards keep their own status underneath, so save one batch per status.
  const change = list.filter((c) => isArchived(c) !== archive);
  const byStatus = {};
  change.forEach((c) => { (byStatus[statusOf(c)] ||= []).push(c); });
  let ok = true;
  for (const [status, batch] of Object.entries(byStatus)) {
    ok = (await patchMany(batch, { status: archive ? `Archived:${status}` : status })) && ok;
  }
  list.forEach((c) => selected.delete(c.id));
  render();
  if (ok) {
    const what = change.length === 1 ? change[0].name : plural(change.length);
    say(archive
      ? `Archived ${what}. To see or restore archived cards, choose Archived in the status filter.`
      : `Restored ${what}.`);
  }
}

/** Deletes for good, after asking. Returns true if they were removed. */
async function removeCards(list) {
  const what = list.length === 1 ? `${list[0].name} from ${list[0].deck}` : plural(list.length);
  if (!confirm(`Remove ${what} for good? This can't be undone. (Archive hides a card but keeps it.)`)) return false;
  const ids = list.map((c) => c.id);
  const { error } = await db.from('cards').delete().in('id', ids);
  if (error) { say(error.message, true); await loadAll(); return false; }
  cards = cards.filter((c) => !ids.includes(c.id));
  ids.forEach((id) => selected.delete(id));
  render();
  say(`Removed ${what}.`);
  return true;
}

async function addCard(name) {
  if (!activeDeck) { say('Add a deck first — ⋯ menu → New deck.', true); return; }
  el.add.disabled = true;
  say(`Looking up ${name}…`);
  try {
    let card;
    try {
      card = await scryfallNamed(name);
    } catch (err) {
      // Not a card name — treat it as a description of what the card should do.
      if (/could not find/.test(err.message)) {
        hideSuggestions();
        say('');
        await findCards(name);
        return;
      }
      throw err;
    }
    await addCardObject(card);
    el.input.value = '';
    hideSuggestions();
  } catch (err) {
    say(err.message || String(err), true);
  } finally {
    el.add.disabled = false;
  }
}

/** Adds a full Scryfall card object to the active deck. */
async function addCardObject(card, deck = activeDeck) {
  const row = { ...toRow(card), deck, who: me, status: 'Want' };
  const { data, error } = await db.from('cards').insert(row).select().single();
  if (error) throw error;
  cards.push(data);
  render();
  say(`Added ${data.name} to ${deck}.`);
  return data;
}

async function refreshPrices() {
  const withIds = cards.filter((c) => c.scryfall_id);
  if (!withIds.length) { say('Nothing to refresh.'); return; }
  say(`Refreshing ${withIds.length} prices…`);
  try {
    const fresh = await scryfallCollection(withIds.map((c) => ({ id: c.scryfall_id })));
    const byId = Object.fromEntries(fresh.map((c) => [c.id, c]));
    let n = 0;
    for (const c of withIds) {
      const f = byId[c.scryfall_id];
      if (!f) continue;
      const price = f.prices && f.prices.usd ? Number(f.prices.usd) : null;
      if (price !== c.price) {
        await db.from('cards')
          .update({ price, price_checked: new Date().toISOString() })
          .eq('id', c.id);
        c.price = price;
        n++;
      }
    }
    render();
    say(n ? `${n} price${n === 1 ? '' : 's'} changed.` : 'Prices are already current.');
  } catch (err) {
    say(err.message || String(err), true);
  }
}

/** Front-face, lowercased — so "Birgi, God of Storytelling" matches the stored "Birgi … // Harnfel …". */
function nameKey(deck, name) {
  return `${deck}::${String(name).split(' // ')[0].trim().toLowerCase()}`;
}

async function importSeed() {
  if (!confirm('Import the deck list and cards from the spreadsheet? Cards already here are kept, not duplicated.')) return;
  try {
    const seed = await (await fetch('seed.json', { cache: 'no-store' })).json();

    for (let i = 0; i < seed.decks.length; i++) {
      const name = seed.decks[i];
      if (decks.some((d) => d.name === name)) continue;
      await db.from('decks').insert({ name, sort_order: i });
    }

    const existing = new Set(cards.map((c) => nameKey(c.deck, c.name)));
    const todo = seed.cards.filter((c) => !existing.has(nameKey(c.deck, c.name)));
    if (!todo.length) { await loadAll(); say('Everything from the spreadsheet is already here.'); return; }

    // One batched Scryfall request instead of one per card.
    say(`Looking up ${todo.length} card${todo.length === 1 ? '' : 's'} on Scryfall…`);
    const found = await scryfallCollection(todo.map((c) => ({ name: c.name })));
    const byKey = {};
    found.forEach((card) => {
      byKey[card.name.toLowerCase()] = card;
      byKey[card.name.split(' // ')[0].toLowerCase()] = card;
    });

    const rows = [];
    const missed = [];
    for (const item of todo) {
      const card = byKey[item.name.toLowerCase()];
      const extra = {
        deck: item.deck,
        who: item.who || null,
        status: item.status || 'Want',
        notes: item.notes || null
      };
      if (card) rows.push({ ...toRow(card), ...extra });
      else { missed.push(item.name); rows.push({ name: item.name, ...extra }); }
    }

    const { error } = await db.from('cards').insert(rows);
    if (error) throw error;
    await loadAll();

    say(missed.length
      ? `Imported ${rows.length}. Scryfall didn't recognise: ${missed.join(', ')} — added by name; fix the spelling or remove them.`
      : `Imported ${rows.length} card${rows.length === 1 ? '' : 's'}.`, missed.length > 0);
  } catch (err) {
    say(err.message || String(err), true);
  }
}

/**
 * Any card stored without Scryfall data (added by name only, or left half-done
 * by an interrupted import) gets looked up and completed. Runs on every load,
 * so gaps fill themselves instead of sitting there silently.
 */
let backfilling = false;
async function backfillMissing() {
  if (backfilling) return;
  const bare = cards.filter((c) => !c.scryfall_id);
  if (!bare.length) return;
  backfilling = true;
  try {
    const found = await scryfallCollection(bare.map((c) => ({ name: c.name })));
    const byKey = {};
    found.forEach((card) => {
      byKey[card.name.toLowerCase()] = card;
      byKey[card.name.split(' // ')[0].toLowerCase()] = card;
    });
    let n = 0;
    for (const c of bare) {
      const card = byKey[c.name.toLowerCase()];
      if (!card) continue;
      const row = toRow(card);
      const { error } = await db.from('cards').update(row).eq('id', c.id);
      if (!error) { Object.assign(c, row); n++; }
    }
    if (n) { render(); say(`Filled in details for ${n} card${n === 1 ? '' : 's'}.`); }
  } catch (err) {
    console.warn('backfill', err);
  } finally {
    backfilling = false;
  }
}

// ----------------------------------------------------------- deck admin

async function newDeck() {
  const name = prompt('Deck name (your commander):');
  if (!name || !name.trim()) return;
  const { error } = await db.from('decks')
    .insert({ name: name.trim(), sort_order: decks.length });
  if (error) return say(error.message, true);
  activeDeck = name.trim();
  localStorage.setItem('deck', activeDeck);
  await loadAll();
}

async function renameDeck() {
  if (!activeDeck) return;
  const name = prompt('New name for this deck:', activeDeck);
  if (!name || name.trim() === activeDeck) return;
  const next = name.trim();
  const { error } = await db.from('decks').update({ name: next }).eq('name', activeDeck);
  if (error) return say(error.message, true);
  await db.from('cards').update({ deck: next }).eq('deck', activeDeck);
  activeDeck = next;
  localStorage.setItem('deck', activeDeck);
  await loadAll();
}

async function deleteDeck() {
  if (!activeDeck) return;
  const n = cards.filter((c) => c.deck === activeDeck).length;
  const deck = activeDeck;
  if (!confirm(n
    ? `Remove the ${deck} deck AND the ${plural(n)} on its list (including archived)? This can't be undone.`
    : `Remove the ${deck} deck? Its list is empty.`)) return;
  const res = await db.from('cards').delete().eq('deck', deck);
  if (res.error) { say(res.error.message, true); return; }
  const { error } = await db.from('decks').delete().eq('name', deck);
  if (error) { say(error.message, true); await loadAll(); return; }
  delete commanders[deck];
  try { localStorage.removeItem('cmdr:' + deck); } catch { /* storage off */ }
  say(`Removed the ${deck} deck.`);
  activeDeck = null;
  localStorage.removeItem('deck');
  await loadAll();
}

// ------------------------------------------------------ autocomplete UI

let suggestions = [];
let suggIndex = -1;

function hideSuggestions() {
  el.sugg.hidden = true;
  el.input.setAttribute('aria-expanded', 'false');
  suggestions = [];
  suggIndex = -1;
}

let suggQuery = '';

function showSuggestions(names, query) {
  suggestions = names.slice(0, 8);
  suggQuery = query;
  suggIndex = -1;
  el.sugg.innerHTML =
    suggestions.map((n, i) => `<li role="option" data-i="${i}">${escapeHtml(n)}</li>`).join('') +
    `<li role="option" class="find-row" data-find="1">🔍 Find cards that “${escapeHtml(query)}”</li>`;
  el.sugg.hidden = false;
  el.input.setAttribute('aria-expanded', 'true');
}

const onType = debounce(async () => {
  const q = el.input.value.trim();
  if (q.length < 2) return hideSuggestions();
  try {
    showSuggestions(await scryfallAutocomplete(q), q);
  } catch { hideSuggestions(); }
}, 220);

function highlight(i) {
  suggIndex = i;
  [...el.sugg.children].forEach((li, n) =>
    li.setAttribute('aria-selected', String(n === i)));
}

// ----------------------------------------------------- commanders

/**
 * Each deck's commander, used to limit suggestions to its colors.
 * Saved in the decks table when the commander column exists (see
 * supabase-setup.sql), otherwise in this browser. If nothing is saved,
 * it is guessed from the deck name and shown so it can be corrected.
 */
const commanders = {};          // deck name -> { name, ci, guessed }
const resolving = new Set();

function ciString(card) {
  const ci = (card.color_identity || []);
  return ci.length ? ['W', 'U', 'B', 'R', 'G'].filter((c) => ci.includes(c)).join('') : 'C';
}

async function commanderFor(deck) {
  if (commanders[deck]) return commanders[deck];

  const row = decks.find((d) => d.name === deck);
  let saved = row && row.commander;
  if (!saved) { try { saved = localStorage.getItem('cmdr:' + deck); } catch { /* storage off */ } }

  let card = null;
  if (saved) {
    try { card = await scryfallNamed(saved); } catch { /* fall through to a guess */ }
  }
  let guessed = false;
  if (!card) {
    const words = deck.split(/[\s,\-]+/).filter((w) => w.length > 1 && !/^(and|the|of)$/i.test(w));
    const q = 'is:commander ' + words.map((w) => `name:${w}`).join(' ');
    const res = await scryFetch(`${SCRY}/cards/search?order=edhrec&q=${encodeURIComponent(q)}`);
    if (res.ok) { card = ((await res.json()).data || [])[0]; guessed = true; }
  }
  if (!card) return null;
  commanders[deck] = { name: card.name, ci: ciString(card), guessed };
  return commanders[deck];
}

function renderCommander() {
  const deck = activeDeck;
  if (!deck) { el.commanderLine.innerHTML = ''; return; }
  const c = commanders[deck];
  if (!c) {
    el.commanderLine.textContent = 'Finding commander…';
    if (!resolving.has(deck)) {
      resolving.add(deck);
      commanderFor(deck)
        .catch(() => null)
        .then(() => { resolving.delete(deck); if (activeDeck === deck) paintCommander(); });
    }
    return;
  }
  paintCommander();
}

function paintCommander() {
  const c = commanders[activeDeck];
  el.commanderLine.innerHTML = c
    ? `Commander: <b>${escapeHtml(c.name)}</b> · <span class="pips">${c.ci}</span>` +
      `${c.guessed ? ' (guessed from the deck name)' : ''}<button type="button" id="change-cmdr">change</button>`
    : `Couldn't work out this deck's commander.<button type="button" id="change-cmdr">set it</button>`;
  const btn = document.getElementById('change-cmdr');
  if (btn) btn.onclick = setCommander;
}

/**
 * Commander picker: shows every commander whose name shares words with the
 * deck name, as clickable cards, plus a search box for anything else.
 */
const picker = {
  dlg: document.getElementById('cmdr-picker'),
  title: document.getElementById('picker-title'),
  search: document.getElementById('picker-search'),
  status: document.getElementById('picker-status'),
  results: document.getElementById('picker-results')
};

function commanderQuery(text) {
  const words = String(text).split(/[\s,\-]+/)
    .filter((w) => w.length > 1 && !/^(and|the|of)$/i.test(w))
    .map((w) => w.replace(/[^\w']/g, ''))
    .filter(Boolean);
  return words.length ? 'is:commander ' + words.map((w) => `name:${w}`).join(' ') : '';
}

async function loadPickerResults(text) {
  const q = commanderQuery(text);
  picker.results.innerHTML = '';
  if (!q) { picker.status.textContent = 'Type part of a commander\'s name.'; return; }
  picker.status.textContent = 'Searching…';
  try {
    const found = await scrySearch(q);
    const current = !picker.adding && commanders[activeDeck] && commanders[activeDeck].name;
    picker.status.textContent = found.length
      ? (found.length === 1 ? 'One match.' : `${found.length} matches — tap the one you play.`)
      : 'No commanders matched. Try a different part of the name.';
    found.slice(0, 30)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
      .forEach((card) => {
      const face = faceOf(card);
      const img = face.image_uris ? face.image_uris.normal || face.image_uris.small : '';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pick' + (card.name === current ? ' current' : '');
      btn.innerHTML = `
        <img loading="lazy" alt="" src="${escapeHtml(img)}">
        <span class="pick-name">${escapeHtml(card.name)}</span>
        <span class="pick-ci">${ciString(card)}${card.name === current ? ' · current' : ''}</span>`;
      btn.onclick = () => (picker.adding ? addDeckFor(card) : chooseCommander(card));
      picker.results.appendChild(btn);
    });
  } catch (err) {
    picker.status.textContent = err.message || String(err);
  }
}

/** The + button: search for a commander, tap it, and its deck tab is created. */
function openAddDeck() {
  picker.adding = true;
  picker.title.textContent = 'Add a commander deck';
  picker.search.value = '';
  picker.results.innerHTML = '';
  picker.status.textContent = 'Type part of a commander\'s name, then tap the card.';
  picker.dlg.showModal();
  picker.search.focus();
}

async function addDeckFor(card) {
  picker.dlg.close();
  const full = card.name.split(' // ')[0];
  const taken = (n) => decks.some((d) => d.name.toLowerCase() === n.toLowerCase());
  const short = full.split(',')[0];
  const name = taken(short) ? full : short;
  if (taken(name)) { say(`You already have a deck called ${name}.`, true); return; }
  const order = Math.max(-1, ...decks.map((d) => d.sort_order || 0)) + 1;
  const { error } = await db.from('decks').insert({ name, sort_order: order, commander: card.name });
  if (error) { say(error.message, true); return; }
  commanders[name] = { name: card.name, ci: ciString(card), guessed: false };
  activeDeck = name;
  activeGroup = null;
  el.finder.hidden = true;
  localStorage.setItem('deck', name);
  await loadAll();
  say(`Added the ${name} deck.`);
}

async function setCommander() {
  picker.adding = false;
  const deck = activeDeck;
  picker.title.textContent = `Commander for ${deck}`;
  picker.search.value = '';
  picker.dlg.showModal();
  await loadPickerResults(deck);
}

async function chooseCommander(card) {
  const deck = activeDeck;
  picker.dlg.close();
  commanders[deck] = { name: card.name, ci: ciString(card), guessed: false };
  const row = decks.find((d) => d.name === deck);
  if (row) row.commander = card.name;
  try { localStorage.setItem('cmdr:' + deck, card.name); } catch { /* storage off */ }
  paintCommander();
  const { error } = await db.from('decks').update({ commander: card.name }).eq('name', deck);
  say(error ? `Saved on this device only: ${error.message}` : `${deck} commander set to ${card.name}.`, !!error);
  if (!el.finder.hidden && lastFind) findCards(lastFind);
}

picker.search.addEventListener('input', debounce(() => loadPickerResults(picker.search.value), 300));
document.getElementById('picker-close').onclick = () => picker.dlg.close();

// ---------------------------------------------------- card finder

/**
 * Turns a plain-English description ("destroy target enchantment") into a
 * Scryfall search limited to the commander's colors and Commander-legal
 * cards, ranked by how often they show up in Commander decks (EDHREC).
 * Text that already looks like Scryfall syntax (has a colon) is passed
 * through as-is, so "otag:removal" etc. also work.
 */
let lastFind = '';

async function scrySearch(q) {
  const res = await scryFetch(`${SCRY}/cards/search?order=edhrec&unique=cards&q=${encodeURIComponent(q)}`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`Scryfall returned ${res.status}.`);
  return (await res.json()).data || [];
}

async function findCards(text) {
  text = (text || '').trim();
  if (!text || !activeDeck) return;
  lastFind = text;

  el.finder.hidden = false;
  el.finderTitle.textContent = `Cards that “${text}”`;
  el.finderSub.textContent = 'Searching…';
  el.finderResults.innerHTML = '';

  try {
    const cmdr = await commanderFor(activeDeck);
    const colors = cmdr ? ` id<=${cmdr.ci}` : '';
    const limits = `${colors} f:commander -t:basic`;

    let found;
    if (text.includes(':')) {
      found = await scrySearch(text + limits);
    } else {
      // Match every word rather than the exact phrase: "destroy target
      // enchantment" should still find Disenchant ("destroy target artifact
      // or enchantment"). EDHREC ordering floats the strong picks to the top.
      const words = text.replace(/["()]/g, '').split(/\s+/)
        .filter((w) => w.length > 2 && !/^(the|and|for|with|that|any|all|card|cards)$/i.test(w));
      found = words.length ? await scrySearch(words.map((w) => `o:${w}`).join(' ') + limits) : [];
    }

    const top = found.slice(0, 24);
    el.finderSub.textContent = top.length
      ? `${cmdr ? `In ${cmdr.name}'s colors (${cmdr.ci}), ` : ''}Commander-legal, most-played first.`
      : `Nothing matched${cmdr ? ` in ${cmdr.name}'s colors (${cmdr.ci})` : ''}. Try fewer or different words.`;

    const onList = new Set(cards.filter((c) => c.deck === activeDeck && !isArchived(c))
      .map((c) => c.name.split(' // ')[0].toLowerCase()));

    el.finderResults.innerHTML = '';
    top.forEach((card) => {
      const face = faceOf(card);
      const img = face.image_uris ? face.image_uris.small : '';
      const price = card.prices && card.prices.usd ? '$' + Number(card.prices.usd).toFixed(2) : '—';
      const already = onList.has(card.name.split(' // ')[0].toLowerCase());

      const node = document.createElement('div');
      node.className = 'finder-card';
      node.innerHTML = `
        <img loading="lazy" alt="${escapeHtml(card.name)}" src="${escapeHtml(img)}">
        <div class="fc-meta"><span class="fc-name" title="${escapeHtml(card.name)}">${escapeHtml(card.name)}</span><span>${price}</span></div>
        <button type="button" ${already ? 'disabled' : ''}>${already ? 'On the list' : 'Add'}</button>`;

      node.querySelector('img').onclick = () => openDetail({ ...toRow(card), deck: activeDeck }, true);
      const btn = node.querySelector('button');
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await addCardObject(card);
          btn.textContent = 'Added';
        } catch (err) {
          btn.disabled = false;
          say(err.message || String(err), true);
        }
      };
      el.finderResults.appendChild(node);
    });
  } catch (err) {
    el.finderSub.textContent = err.message || String(err);
  }
}

// ------------------------------------------------------------ wiring up

function wire() {
  el.title.textContent = CFG.TITLE || 'Commander Organizer';
  document.title = el.title.textContent;

  el.whoami.innerHTML = PEOPLE
    .map((p) => `<option ${p === me ? 'selected' : ''}>${escapeHtml(p)}</option>`).join('');
  el.whoami.onchange = () => { me = el.whoami.value; localStorage.setItem('me', me); };

  document.getElementById('deck-add').onclick = openAddDeck;

  const picked = () => cards.filter((c) => selected.has(c.id));
  document.getElementById('select-group').onchange = async (e) => {
    const g = e.target.value === '__none__' ? null : resolveGroup(e.target.value);
    if (g === undefined) { renderSelection(); return; }
    const list = picked();
    if (await patchMany(list, { priority: g })) {
      selected.clear();
      render();
      say(g ? `Put ${plural(list.length)} in ${g} · ${money(sumPrice(list))}.` : `Took ${plural(list.length)} out of their group.`);
    }
  };
  document.getElementById('select-archive').onclick = () => {
    const list = picked();
    setArchived(list, !list.every(isArchived));
  };
  document.getElementById('select-remove').onclick = () => removeCards(picked());
  document.getElementById('select-all').onclick = () => { visibleCards().forEach((c) => selected.add(c.id)); renderCards(); };
  document.getElementById('select-clear').onclick = () => { selected.clear(); renderCards(); };

  const sortSel = document.getElementById('deck-sort');
  sortSel.value = deckSort;
  sortSel.onchange = () => {
    deckSort = sortSel.value;
    try { localStorage.setItem('deckSort', deckSort); } catch { /* storage off */ }
    renderTabs();
    const current = el.tabs.querySelector('[aria-current="true"]');
    if (current) current.scrollIntoView({ block: 'nearest', inline: 'center' });
  };

  el.filterWho.innerHTML =
    `<option value="">Anyone</option>` +
    PEOPLE.map((p) => `<option>${escapeHtml(p)}</option>`).join('') +
    `<option>Both</option>`;

  el.input.addEventListener('input', onType);
  el.input.addEventListener('keydown', (e) => {
    if (el.sugg.hidden) {
      if (e.key === 'Enter' && el.input.value.trim()) addCard(el.input.value.trim());
      return;
    }
    if (e.key === 'ArrowDown') { e.preventDefault(); highlight(Math.min(suggIndex + 1, suggestions.length)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); highlight(Math.max(suggIndex - 1, 0)); }
    else if (e.key === 'Enter') {
      e.preventDefault();
      const text = el.input.value.trim();
      if (suggIndex === suggestions.length) { hideSuggestions(); findCards(text); }
      else if (suggIndex >= 0) addCard(suggestions[suggIndex]);
      else if (!suggestions.length) { hideSuggestions(); findCards(text); }
      else addCard(text);
    } else if (e.key === 'Escape') hideSuggestions();
  });

  el.sugg.onclick = (e) => {
    const li = e.target.closest('li');
    if (!li) return;
    if (li.dataset.find) { hideSuggestions(); findCards(suggQuery); }
    else addCard(suggestions[Number(li.dataset.i)]);
  };

  el.finderClose.onclick = () => { el.finder.hidden = true; };

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.combo')) hideSuggestions();
  });

  el.add.onclick = () => {
    const v = el.input.value.trim();
    if (v) addCard(v);
  };

  [el.filterStatus, el.filterWho].forEach((s) => (s.onchange = renderCards));
  try { el.sortBy.value = localStorage.getItem('cardSort') || 'custom'; } catch { /* storage off */ }
  if (!el.sortBy.value) el.sortBy.value = 'custom';
  el.sortBy.onchange = () => {
    try { localStorage.setItem('cardSort', el.sortBy.value); } catch { /* storage off */ }
    renderCards();
  };

  el.menuBtn.onclick = () => el.menu.showModal();
  el.menu.querySelector('.close-menu').onclick = () => el.menu.close();
  el.menu.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-action]');
    if (!b) return;
    el.menu.close();
    const actions = {
      'new-deck': newDeck,
      'rename-deck': renameDeck,
      'delete-deck': deleteDeck,
      'refresh-prices': refreshPrices,
      'import-seed': importSeed
    };
    await actions[b.dataset.action]();
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

function subscribeLive() {
  db.channel('buylist')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'cards' }, liveReload)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'decks' }, liveReload)
    .subscribe();
}

async function main() {
  wire();

  if (!CFG.SUPABASE_URL || CFG.SUPABASE_URL.includes('YOUR-PROJECT')) {
    say('config.js still has placeholder values — add your Supabase URL and anon key. See README step 2.', true);
    return;
  }

  db = createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

  try {
    await loadAll();
    subscribeLive();
    say('');
  } catch (err) {
    say(`Could not reach the database: ${err.message || err}`, true);
  }
}

main();
