
const state = {
  items: [],
  filter: 'all',
  board: 'Mainboard',
  q: '',
  updatedAt: null,
};

const $ = (id) => document.getElementById(id);
const body = $('ipoBody');
const cards = $('cards');
let detailLoadToken = 0;

function fmtDate(s) {
  if (!s) return '—';
  // ISO yyyy-mm-dd
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const d = new Date(Date.UTC(+iso[1], +iso[2]-1, +iso[3]));
    return d.toLocaleDateString('en-GB', { day:'2-digit', month:'short', timeZone:'UTC' });
  }
  // "18-Dec" style
  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})/);
  if (m) return `${m[1].padStart(2,'0')} ${m[2]}`;
  return s;
}

function timeAgo(iso) {
  if (!iso) return '—';
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const m = Math.floor(diff/60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m/60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h/24)}d ago`;
}

function statusLabel(s) {
  return ({open:'Open', upcoming:'Upcoming', closed:'Closed', listed:'Listed', 'closing-today':'Closing Today', unknown:'Status N/A'})[s] || s;
}

function badge(status) {
  const s = status || 'unknown';
  return `<span class="badge ${s}"><span class="bdot"></span>${statusLabel(s)}</span>`;
}

function gmpPercent(it) {
  if (typeof it.gmp !== 'number' || !Number.isFinite(it.gmp)) return null;
  const priceText = String(it.priceBand || it.price || '');
  const prices = priceText.match(/[\d,]+(?:\.\d+)?/g) || [];
  const issuePrice = prices.length
    ? Number(prices[prices.length - 1].replace(/,/g, ''))
    : Number(it.price);
  return Number.isFinite(issuePrice) && issuePrice > 0
    ? `${((it.gmp / issuePrice) * 100).toFixed(2)}%`
    : null;
}

function gmpHtml(it) {
  const v = it.gmp;
  if (v == null) return `<span class="gmp neu">—</span>`;
  const cls = v > 0 ? 'pos' : v < 0 ? 'neg' : 'neu';
  const pctValue = it.gmpPct ?? gmpPercent(it);
  const pct = pctValue != null && pctValue !== '' ? `<span class="gmp-pct ${cls}">${escapeHtml(pctValue)}</span>` : '';
  return `<span class="gmp ${cls}">₹${v}</span>${pct}`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function ratingHtml(fire) {
  const s = String(fire || '').trim();
  if (!s || s === '-' || s === '—' || s === '--') return '<span class="muted-val">—</span>';
  const fires = (s.match(/🔥/gu) || []).length;
  if (fires > 0) {
    const filled = '★'.repeat(fires);
    const empty = '☆'.repeat(Math.max(0, 5 - fires));
    return `<span class="rating-stars" title="${escapeHtml(s)}">${filled}<span class="rating-empty">${empty}</span></span>`;
  }
  if (/[★☆]/.test(s)) return `<span class="rating-stars" title="${escapeHtml(s)}">${escapeHtml(s)}</span>`;
  return `<span class="muted-val">${escapeHtml(s)}</span>`;
}

function boardTag(board) {
  const b = (board || 'Mainboard');
  const cls = b === 'SME' ? 'sme' : 'mainboard';
  return `<span class="board-tag ${cls}">${escapeHtml(b)}</span>`;
}

function isListingToday(it) {
  const s = it?.listing;
  if (!s) return false;
  const now = new Date();
  const iso = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return +iso[1] === now.getFullYear() && +iso[2] === (now.getMonth() + 1) && +iso[3] === now.getDate();
  const m = String(s).match(/^(\d{1,2})-([A-Za-z]{3})/);
  if (m) {
    const months = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
    const mi = months[m[2].slice(0,3).toLowerCase()];
    if (mi == null) return false;
    return now.getDate() === +m[1] && now.getMonth() === mi;
  }
  return /today/i.test(String(s));
}

function matches(it) {
  if (state.filter !== 'all') {
    if (state.filter === 'open' && !(it.status === 'open' || it.status === 'closing-today')) return false;
    else if (state.filter === 'listing-today' && !isListingToday(it)) return false;
    else if (state.filter !== 'open' && state.filter !== 'listing-today' && it.status !== state.filter) return false;
  }
  if (state.board !== 'all' && it.board !== state.board) return false;
  if (state.q) {
    const q = state.q.toLowerCase();
    const hay = `${it.name} ${it.board} ${it.status}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function render() {
  const items = state.items.filter(matches);
  const resultCount = $('resultCount');
  if (resultCount) resultCount.textContent = `${items.length} IPO${items.length === 1 ? '' : 's'}`;

  if (items.length === 0) {
    body.innerHTML = `<tr><td colspan="11"><div class="empty-state"><div class="empty-title">No IPOs match</div><div>Try a different filter or search term.</div></div></td></tr>`;
    cards.innerHTML = `<div class="empty-state"><div class="empty-title">No IPOs match</div><div>Try a different filter or search term.</div></div>`;
    return;
  }

  body.innerHTML = items.map(it => `
    <tr data-id="${escapeHtml(it.id)}">
      <td class="col-name">
        <div class="name-cell">
          <div class="name-main">${escapeHtml(it.name)}</div>
          <div class="name-sub">${boardTag(it.board)} ${it.lot ? `<span>Lot ${escapeHtml(it.lot)}</span>` : ''}</div>
        </div>
      </td>
      <td>${badge(it.status)}</td>
      <td>${ratingHtml(it.fire)}</td>
      <td>${gmpHtml(it)}</td>
      <td>${it.subscription ? escapeHtml(it.subscription) : '<span class="muted-val">—</span>'}</td>
      <td>${it.price ? escapeHtml(String(it.price)) : (it.priceBand ? escapeHtml(it.priceBand) : '<span class="muted-val">—</span>')}</td>
      <td>${it.size ? escapeHtml(it.size) : '<span class="muted-val">—</span>'}</td>
      <td>${fmtDate(it.open)}</td>
      <td>${fmtDate(it.close)}</td>
      <td>${fmtDate(it.boa)}</td>
      <td>${fmtDate(it.listing)}</td>
    </tr>
  `).join('');

  cards.innerHTML = items.map(it => `
    <article class="ipo-card" data-id="${escapeHtml(it.id)}">
      <div class="card-top">
        <div>
          <div class="card-name">${escapeHtml(it.name)}</div>
          <div class="card-meta">${ratingHtml(it.fire)} ${boardTag(it.board)} ${badge(it.status)}</div>
        </div>
        <div style="text-align:right">${gmpHtml(it)}</div>
      </div>
      <div class="card-grid">
        <div class="card-field"><div class="k">Subscription</div><div class="v">${escapeHtml(it.subscription || '—')}</div></div>
        <div class="card-field"><div class="k">Price / Band</div><div class="v">${escapeHtml(it.price || it.priceBand || '—')}</div></div>
        <div class="card-field"><div class="k">Size</div><div class="v">${escapeHtml(it.size || '—')}</div></div>
        <div class="card-field"><div class="k">Lot</div><div class="v">${escapeHtml(it.lot || '—')}</div></div>
        <div class="card-field"><div class="k">Open</div><div class="v">${fmtDate(it.open)}</div></div>
        <div class="card-field"><div class="k">Close</div><div class="v">${fmtDate(it.close)}</div></div>
        <div class="card-field"><div class="k">Allotment</div><div class="v">${fmtDate(it.boa)}</div></div>
        <div class="card-field"><div class="k">Listing</div><div class="v">${fmtDate(it.listing)}</div></div>
      </div>
      <div class="card-links">${it.url ? `<a href="${escapeHtml(it.url)}" target="_blank" rel="noopener">View source ↗</a>` : ''}</div>
    </article>
  `).join('');

  // attach click handlers
  document.querySelectorAll('[data-id]').forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;
      const id = el.getAttribute('data-id');
      const it = state.items.find(x => x.id === id);
      if (it) openModal(it);
    });
  });
}

function renderStats() {
  const items = state.items;
  const totalEl = $('statTotal');
  const openEl = $('statOpen');
  const upcomingEl = $('statUpcoming');
  const gmpEl = $('statGmp');
  if (totalEl) totalEl.textContent = items.length;
  const open = items.filter(i => i.status === 'open' || i.status === 'closing-today').length;
  const upcoming = items.filter(i => i.status === 'upcoming').length;
  const gmpPos = items.filter(i => typeof i.gmp === 'number' && i.gmp > 0).length;
  if (openEl) openEl.textContent = open;
  if (upcomingEl) upcomingEl.textContent = upcoming;
  if (gmpEl) gmpEl.textContent = gmpPos;
}

function estimatedListing(it) {
  if (typeof it.gmp !== 'number') return null;
  const priceText = String(it.priceBand || it.price || '');
  const prices = priceText.match(/[\d,]+(?:\.\d+)?/g) || [];
  const upperPrice = prices.length ? Number(prices[prices.length - 1].replace(/,/g, '')) : Number(it.price);
  return Number.isFinite(upperPrice) && upperPrice > 0 ? `₹${(upperPrice + it.gmp).toLocaleString('en-IN')}` : null;
}

function renderSummary(it, summary = {}) {
  const metrics = [
    ['Price Band', summary.priceBand || it.priceBand || it.price || '—'],
    ['Live GMP', summary.liveGmp || (it.gmp == null ? '—' : `₹${it.gmp}`)],
    ['Subscription', summary.subscription || it.subscription || '—'],
    ['Total Issue Size', summary.issueSize || it.size || '—'],
    ['Est. Listing', summary.estimatedListing || estimatedListing(it) || '—'],
  ];
  const el = $('modalSummary');
  if (el) el.innerHTML = metrics.map(([label, value]) => `
    <div class="summary-metric">
      <div class="summary-metric-label">${escapeHtml(label)}</div>
      <div class="summary-metric-value">${escapeHtml(String(value))}</div>
    </div>
  `).join('');
}

function renderSubscriptionDetail(detail) {
  const categoriesEl = $('subscriptionCategories');
  const daywiseEl = $('subscriptionDaywise');
  const updatedEl = $('subscriptionUpdated');
  const errorEl = $('subscriptionError');
  const categories = detail.categories || [];
  if (updatedEl) updatedEl.textContent = detail.updated || '';
  if (errorEl) errorEl.textContent = '';

  if (categoriesEl) {
    categoriesEl.innerHTML = categories.map(category => `
      <article class="subscription-category${category.isTotal ? ' total' : ''}">
        <div class="subscription-category-label">
          <span class="subscription-category-name">${escapeHtml(category.label)}</span>
          ${category.shareOfTotal ? `<span class="subscription-category-percent">${escapeHtml(category.shareOfTotal)}</span>` : ''}
        </div>
        <div class="subscription-category-stat">
          <div class="subscription-category-value">${escapeHtml(category.subscription || '—')}</div>
          ${category.allotmentChances && category.allotmentChances !== '-'
            ? `<div class="subscription-chances">${escapeHtml(category.allotmentChances.replace(/^Allotment Chances:\s*/i, ''))}</div>`
            : ''}
        </div>
        <div class="subscription-category-meta">
          ${[category.shares, category.lots].filter(Boolean).map(value => `<span>${escapeHtml(value)}</span>`).join('')}
        </div>
      </article>
    `).join('');
  }

  if (daywiseEl) {
    const rows = detail.daywise || [];
    if (!rows.length) daywiseEl.innerHTML = '';
    else {
      const headers = Object.keys(rows[0]);
      daywiseEl.innerHTML = `
        <h5 class="daywise-title">Day-wise subscription</h5>
        <div class="daywise-scroll"><table class="daywise-table">
          <thead><tr>${headers.map(header => `<th>${escapeHtml(header)}</th>`).join('')}</tr></thead>
          <tbody>${rows.map(row => `<tr>${headers.map(header => `<td>${escapeHtml(row[header] || '—')}</td>`).join('')}</tr>`).join('')}</tbody>
        </table></div>
      `;
    }
  }

  if (errorEl && !categories.length) errorEl.textContent = 'No live category subscription data is available from InvestorGain yet.';
}

async function loadSubscriptionDetail(it, requestToken) {
  const errorEl = $('subscriptionError');
  const categoriesEl = $('subscriptionCategories');
  const url = String(it.subscriptionUrl || '');
  const match = url.match(/^https:\/\/www\.investorgain\.com\/subscription\/([a-z0-9-]+)\/(\d+)\/$/i);
  if (!match) {
    if (categoriesEl) categoriesEl.innerHTML = '';
    if (errorEl) errorEl.textContent = 'InvestorGain subscription details are not linked for this IPO.';
    return;
  }

  try {
    const r = await fetch(`/api/ipo-subscription/${encodeURIComponent(match[1])}/${match[2]}`, { cache: 'no-store' });
    const detail = await r.json();
    if (!r.ok) throw new Error(detail.error || `API ${r.status}`);
    if (requestToken !== detailLoadToken) return;
    renderSummary(it, detail.summary || {});
    renderSubscriptionDetail(detail);
  } catch (e) {
    if (requestToken !== detailLoadToken) return;
    if (categoriesEl) categoriesEl.innerHTML = '';
    if (errorEl) errorEl.textContent = `Could not load InvestorGain subscription details. ${e.message}`;
  }
}

function openModal(it) {
  const requestToken = ++detailLoadToken;
  const modalBoard = $('modalBoard');
  const modalTitle = $('modalTitle');
  const modalStatus = $('modalStatus');
  const modalLinks = $('modalLinks');
  const modal = $('detailModal');
  const updated = $('modalUpdated');
  if (modalBoard) modalBoard.textContent = `${it.board} IPO`;
  if (modalTitle) modalTitle.textContent = it.name;
  if (modalStatus) {
    modalStatus.className = `badge ${it.status || 'unknown'}`;
    modalStatus.innerHTML = `<span class="bdot"></span>${statusLabel(it.status)}`;
  }
  if (updated) updated.textContent = it.updated ? `Row updated ${it.updated}` : '';
  renderSummary(it);
  $('subscriptionUpdated').textContent = '';
  $('subscriptionCategories').innerHTML = '<div class="subscription-loading">Loading InvestorGain subscription details…</div>';
  $('subscriptionDaywise').innerHTML = '';
  $('subscriptionError').textContent = '';

  const links = [];
  if (it.subscriptionUrl) links.push(`<a class="source-link" href="${escapeHtml(it.subscriptionUrl)}" target="_blank" rel="noopener">Open full InvestorGain details ↗</a>`);
  if (it.url) links.push(`<a class="source-link" href="${escapeHtml(it.url)}" target="_blank" rel="noopener">Open GMP history ↗</a>`);
  if (modalLinks) modalLinks.innerHTML = links.join('');

  if (modal) modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  loadSubscriptionDetail(it, requestToken);
}

function closeModal() {
  detailLoadToken++;
  const modal = $('detailModal');
  if (modal) modal.classList.add('hidden');
  document.body.style.overflow = '';
}

async function load(force=false) {
  const btn = $('refreshBtn');
  const icon = $('refreshIcon');
  const banner = $('errorBanner');
  if (btn) btn.disabled = true;
  if (icon) icon.classList.add('spinning');
  if (banner) banner.classList.add('hidden');
  try {
    const r = await fetch(`/api/ipos${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(`API ${r.status}`);
    const data = await r.json();
    state.items = data.items || [];
    state.updatedAt = data.updatedAt;
    renderStats();
    render();
    const lastUpdated = $('lastUpdated');
    if (lastUpdated) lastUpdated.textContent = 'Updated just now';
    if (data.errors && data.errors.length && banner) {
      banner.textContent = `Some data could not be loaded: ${data.errors.join(' | ')}`;
      banner.classList.remove('hidden');
    }
  } catch (e) {
    if (banner) {
      banner.textContent = `Could not load IPO data. ${e.message}. You can still try refresh.`;
      banner.classList.remove('hidden');
    }
    const lastUpdated = $('lastUpdated');
    if (lastUpdated) lastUpdated.textContent = 'Update failed';
    const dot = document.querySelector('.dot');
    if (dot) dot.classList.add('error');
    if (!state.items.length) {
      body.innerHTML = `<tr><td colspan="11"><div class="empty-state"><div class="empty-title">Could not load data</div><div>${escapeHtml(e.message)}</div></div></td></tr>`;
    }
  } finally {
    if (btn) btn.disabled = false;
    if (icon) icon.classList.remove('spinning');
  }
}

// Filters
function syncFilterControls() {
  document.querySelectorAll('[data-filter]').forEach(btn => {
    const active = btn.dataset.filter === state.filter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  document.querySelectorAll('[data-board]').forEach(btn => {
    const active = btn.dataset.board === state.board;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });
  const filterCount = $('mobileFilterCount');
  if (filterCount) {
    const count = Number(state.filter !== 'all') + Number(state.board !== 'all');
    filterCount.textContent = String(count);
    filterCount.classList.toggle('hidden', count === 0);
  }
}

function openMobileFilterSheet() {
  $('mobileFilterSheet')?.classList.remove('hidden');
  $('mobileFilterBackdrop')?.classList.remove('hidden');
  $('mobileFilterOpen')?.setAttribute('aria-expanded', 'true');
  document.body.style.overflow = 'hidden';
  document.querySelector('.mobile-filter-option')?.focus();
}

function closeMobileFilterSheet() {
  $('mobileFilterSheet')?.classList.add('hidden');
  $('mobileFilterBackdrop')?.classList.add('hidden');
  $('mobileFilterOpen')?.setAttribute('aria-expanded', 'false');
  if ($('detailModal')?.classList.contains('hidden')) document.body.style.overflow = '';
  $('mobileFilterOpen')?.focus();
}

function setupFilters() {
  document.querySelectorAll('[data-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      syncFilterControls();
      render();
    });
  });
  document.querySelectorAll('[data-board]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.board = btn.dataset.board;
      syncFilterControls();
      render();
    });
  });
  $('mobileFilterOpen')?.addEventListener('click', openMobileFilterSheet);
  $('mobileFilterClose')?.addEventListener('click', closeMobileFilterSheet);
  $('mobileFilterBackdrop')?.addEventListener('click', closeMobileFilterSheet);
  $('searchInput').addEventListener('input', (e) => { state.q = e.target.value.trim(); render(); });
  $('refreshBtn').addEventListener('click', () => load(true));
  $('modalClose').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', closeModal);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!$('mobileFilterSheet')?.classList.contains('hidden')) closeMobileFilterSheet();
    else closeModal();
  });
  syncFilterControls();
}

// PWA install
let deferredPrompt = null;
const installBtn = $('installBtn');
const isStandalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isMobile = /android|iphone|ipad|ipod/i.test(navigator.userAgent)
  || window.matchMedia?.('(pointer: coarse)').matches;

function revealInstallButton() {
  if (!installBtn || isStandalone) return;
  installBtn.classList.remove('hidden');
  const label = isIOS ? 'Add to Home Screen' : 'Install app';
  installBtn.setAttribute('aria-label', label);
  installBtn.title = label;
}
function closeInstallGuide() {
  $('installGuide')?.classList.add('hidden');
}
function openInstallGuide() {
  const guide = $('installGuide');
  if (!guide) return;
  const steps = $('installGuideSteps');
  if (steps) {
    steps.innerHTML = isIOS
      ? '<li>Tap the <b>Share</b> button in Safari.</li><li>Choose <b>Add to Home Screen</b>.</li><li>Tap <b>Add</b> to finish.</li>'
      : '<li>Open your browser menu.</li><li>Tap <b>Install app</b> or <b>Add to Home Screen</b>.</li>';
  }
  guide.classList.remove('hidden');
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  revealInstallButton();
});
if (isMobile) revealInstallButton();

if (installBtn) {
  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      const promptEvent = deferredPrompt;
      deferredPrompt = null;
      installBtn.classList.add('hidden');
      promptEvent.prompt();
      try { await promptEvent.userChoice; } catch {}
      return;
    }
    openInstallGuide();
  });
}
$('installGuideClose')?.addEventListener('click', closeInstallGuide);
$('installGuideBackdrop')?.addEventListener('click', closeInstallGuide);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeInstallGuide();
});
window.addEventListener('appinstalled', () => {
  deferredPrompt = null;
  installBtn?.classList.add('hidden');
  closeInstallGuide();
});

// Service worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

setupFilters();
load(false);
// auto refresh every 5 minutes
setInterval(() => load(false), 5 * 60 * 1000);
// update "ago" label
setInterval(() => {
  const lastUpdated = $('lastUpdated');
  if (state.updatedAt && lastUpdated) lastUpdated.textContent = `Updated ${timeAgo(state.updatedAt)}`;
}, 30000);







