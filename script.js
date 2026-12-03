/* =========================================================
   SplitEasy — group bill splitter (static, offline-first)
   ========================================================= */

/* ---------------- PWA INSTALL ---------------- */
// The Install button is ALWAYS visible (also after you uninstall the app). Where the browser offers a
// one-tap install we use it; otherwise (iPhone, Firefox, or Chrome's pause after an uninstall) we explain how.
let deferredPrompt;
const isInstalled = () => (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
const installBtn = document.getElementById('installBtn');
installBtn.style.display = 'inline-block';
installBtn.textContent = isInstalled() ? '✓ Installed' : '⬇ Install';
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; });
window.addEventListener('appinstalled', () => { deferredPrompt = null; toast('SplitEasy installed'); });
installBtn.addEventListener('click', async () => {
  if(isInstalled()){ toast('SplitEasy is already installed on this device'); return; }
  if(deferredPrompt){
    deferredPrompt.prompt();
    await deferredPrompt.userChoice;
    deferredPrompt = null;   // each prompt can be used once; the button stays and explains next time
    return;
  }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  alert(ios ? 'To install SplitEasy on your iPhone/iPad:\n\n1. Tap the Share button in Safari\n2. Choose "Add to Home Screen"\n3. Tap Add' : 'To install SplitEasy:\n\nOpen your browser menu (three dots) and choose "Install app" or "Add to Home screen".\n\nIf you do not see it, open this page in Chrome or Edge.');
});

/* ---------------- STORAGE ---------------- */
const USER_KEY = 'se_user';
const SPLITS_KEY = 'se_splits';
const DEFAULT_PAY_MODES = ['Cash', 'UPI', 'Card'];
const DEFAULT_CURRENCY = '₹';   // existing splits keep whatever currency they were made with

function load(key, fallback){
  try{ const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; }
  catch(_){ return fallback; }
}
function save(key, value){
  try{ localStorage.setItem(key, JSON.stringify(value)); }
  catch(_){ toast('Could not save — storage is full or blocked'); }
}

// Cloud mode (Supabase configured): accounts + shared, live splits.
// Otherwise: offline mode, everything lives in this browser.
const CLOUD = !!(window.Cloud && Cloud.enabled);
// Offline-first everywhere (browser tab and installed app): once you've logged in, the login, every
// split and every change are kept on this device. Changes made offline are queued and sync later.
const IS_PWA = true;

/* ---------------- CATEGORIES ---------------- */
const CATEGORIES = [   // shown as a 4 x 2 grid
  { id: 'Traveling', icon: '✈️' }, { id: 'Local transport', icon: '🛺' }, { id: 'Food', icon: '🍽️' }, { id: 'Snacks', icon: '🍿' },
  { id: 'Liquor/Cigarettes', icon: '🍺' }, { id: 'Activities/Tickets', icon: '🎟️' }, { id: 'Shopping', icon: '🛍️' }, { id: 'Others', icon: '📦' }
];
// Entries saved with the earlier, longer list keep working: they're shown under the matching new category.
const LEGACY_CATS = {
  Train: 'Traveling', Bus: 'Traveling', Flight: 'Traveling', Car: 'Traveling', Petrol: 'Traveling',
  Liquor: 'Liquor/Cigarettes', Cigarette: 'Liquor/Cigarettes', Hotel: 'Others', Medicine: 'Others', Other: 'Others'
};
function normCat(id){ return LEGACY_CATS[id] || id || ''; }
// Time of day. A slot is saved as its fixed time below; any other time counts as an exact time.
const SLOTS = [
  { name: 'Morning', icon: '🌅', time: '09:01' }, { name: 'Afternoon', icon: '☀️', time: '14:01' },
  { name: 'Evening', icon: '🌇', time: '18:31' }, { name: 'Night', icon: '🌙', time: '21:31' }
];
function slotOf(time) {   // 'HH:MM' -> the slot it falls in
  const h = parseInt(String(time).slice(0, 2), 10);
  if (isNaN(h)) return null;
  return h >= 5 && h < 12 ? SLOTS[0] : h >= 12 && h < 17 ? SLOTS[1] : h >= 17 && h < 21 ? SLOTS[2] : SLOTS[3];
}
function isSlotTime(time) { return SLOTS.some(s => s.time === String(time).slice(0, 5)); }
// "Sent money": one person paid another outside the expenses (stored as an entry with this category,
// paidBy = sender, splitAmong = [receiver]). It never counts as spending; it only moves the balances.
const TRANSFER = 'transfer';
function isTransfer(e){ return e.category === TRANSFER; }
function catIcon(id){ const c = CATEGORIES.find(x => x.id === normCat(id)); return c ? c.icon : ''; }
// What the list shows for a category / sort key.
function catName(e){ return isTransfer(e) ? 'Sent money' : normCat(e.category); }
// Amounts carry no − sign. Only old "received" entries keep a + so they aren't mistaken for spending.
function amtText(e, c){ return `${e.sign > 0 && !isTransfer(e) ? '+' : ''}${c}${formatNum(e.amount)}`; }
// Bigger amounts get a smaller font so they always fit their fixed column on the phone card.
function amtSize(txt){ const n = txt.length; return n <= 7 ? '' : ` style="--afs:${Math.max(7.5, Math.floor(640 / (0.62 * n)) / 10)}px"`; }
function viaIcon(v){ return /cash/i.test(v) ? '💵' : /upi/i.test(v) ? '📲' : '💳'; }
function toChip(name){ return `<span class="to-chip">${personAvatar(name)}<span>${escapeHtml(name)}</span></span>`; }
const GUEST_NAME = 'Me';      // who "you" are before logging in; swapped for your name on sync

let user = CLOUD ? null : load(USER_KEY, null);    // {name, email, id?}
let splits = {};                                   // {id: split}
let cloudLoading = true;
let authReady = !CLOUD;

// Not logged in (or no Supabase): splits live only on this device.
function localMode(){ return !CLOUD || !user; }
function me(){ return user ? user.name : GUEST_NAME; }
function newId(prefix){ return CLOUD ? crypto.randomUUID() : uid(prefix); }

let cacheTimer;
function persistSplits(){
  if(!localMode()){
    // Logged in: the installed app keeps a copy of everything for offline use.
    if(!IS_PWA) return;
    clearTimeout(cacheTimer);
    const key = cacheKey(), data = splits;
    cacheTimer = setTimeout(() => Store.set(key, data).catch(() => {}), 300);
    return;
  }
  Store.set(SPLITS_KEY, splits).catch(() => toast('Could not save — storage is full or blocked'));
}
function cacheKey(){ return 'cache_' + user.id; }
function outboxKey(){ return 'outbox_' + user.id; }

/* --- saving changes --- */
// Each change is a small, replayable operation. Online it goes straight to
// Supabase; in the installed app it's queued while offline and sent later.
let outbox = [];
let syncing = false;

function isNetworkError(err){
  return !navigator.onLine || /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test((err && err.message) || '');
}

function runOp(op){
  const s = getSplit(op.splitId);
  switch(op.type){
    case 'createSplit':   return s && Cloud.createSplit(s);
    case 'saveSplitMeta': return s && Cloud.saveSplitMeta(s);
    case 'addPerson':     return s && Cloud.addPerson(s, op.name);
    case 'renamePerson':  return s && Cloud.renamePerson(s, op.from, op.to);
    case 'removePerson':  return s && Cloud.removePerson(s, op.name);
    case 'saveEntry': {
      const en = s && s.entries.find(e => e.id === op.entryId);
      return en && Cloud.saveEntry(s, en);
    }
    case 'deleteEntry':   return Cloud.deleteEntry({ id: op.entryId });
    case 'deleteSplit':   return Cloud.deleteSplit({ id: op.splitId });
    case 'leaveSplit':    return Cloud.leaveSplit({ id: op.splitId });
  }
}

async function push(op){
  if(localMode()){ persistSplits(); return true; }
  // Keep order: once something is queued, later changes queue behind it.
  if(IS_PWA && (outbox.length || !navigator.onLine)){ queueOp(op); return true; }
  try{
    await runOp(op);
    persistSplits();
    return true;
  } catch(err){
    if(IS_PWA && isNetworkError(err)){ queueOp(op); return true; }
    toast(isNetworkError(err) ? 'You’re offline — that change wasn’t saved' : (err.message || 'Could not save'));
    if(op.splitId) await refreshSplit(op.splitId);
    return false;
  }
}

function queueOp(op){
  outbox.push(op);
  Store.set(outboxKey(), outbox).catch(() => {});
  persistSplits();
  renderStatusBar();
}

async function flushOutbox(){
  while(outbox.length){
    try{ await runOp(outbox[0]); }
    catch(err){
      if(isNetworkError(err)) throw err;   // still offline: keep the rest for later
      toast(`A change made offline couldn’t be saved: ${err.message}`);
    }
    outbox.shift();
    await Store.set(outboxKey(), outbox).catch(() => {});
    renderStatusBar();
  }
}

async function refreshSplit(id){
  try{
    const fresh = await Cloud.loadSplit(id);
    if(fresh) splits[id] = fresh; else delete splits[id];
  } catch(_){ /* offline — keep what we have */ }
  rerender(id);
}
function getSplit(id){ return splits[id] || null; }
function liveEntries(split){ return split.entries.filter(e => !e.deleted); }
function touch(obj){ obj.updatedAt = Date.now(); obj.updatedBy = me(); }

/* ---------------- AUTH ---------------- */
let afterLogin = null;

function renderAuth(){
  const area = $('authArea');
  if(user){
    area.innerHTML = `
      <div class="user-pill">
        <button class="user-avatar" id="avatarBtn" title="Your profile" aria-label="Your profile">${avatarInner(user)}</button>
      </div>`;
    $('avatarBtn').onclick = openProfile;
  } else {
    area.innerHTML = `<button class="btn-primary btn-small" id="loginBtn">Log in</button>`;
    $('loginBtn').onclick = () => openLogin();
  }
}

// Photo if we have one, else initials (also if the photo fails to load).
function avatarInner(u){
  return u.avatar
    ? `<img src="${escapeHtml(u.avatar)}" alt="" referrerpolicy="no-referrer" data-i="${escapeHtml(initials(u.name))}" onerror="this.replaceWith(this.dataset.i)">`
    : escapeHtml(initials(u.name));
}

function openProfile(){
  if(!user) return;
  $('profileAvatar').innerHTML = avatarInner(user);
  $('profileName').textContent = user.name;
  $('profileEmail').textContent = user.email || '';
  $('profileEmail').hidden = !user.email;
  const count = Object.keys(splits).length;
  $('profileMeta').textContent = (CLOUD ? 'Signed in with Google' : 'Saved on this device') +
    ` · ${count} split${count === 1 ? '' : 's'}`;
  openSheet('profileSheet');
}
$('profileLogoutBtn').onclick = () => { closeSheet('profileSheet'); logOut(); };

// The profile popup is the confirmation; only ask again if unsynced changes would be lost.
async function logOut(){
  const pending = CLOUD ? outbox.length : 0;
  if(pending){
    const ok = await confirmDialog({
      icon: '👋',
      title: 'Log out?',
      message: `You have <strong>${pending} change${pending > 1 ? 's' : ''}</strong> that haven’t synced yet — they’ll be lost if you log out now.`,
      confirmLabel: 'Log out'
    });
    if(!ok) return;
  }
  if(CLOUD){
    const id = user.id;
    try{ await Cloud.signOut(); } catch(err){ toast(err.message); }
    // Don't leave your account's offline copy behind on this device.
    await Store.del('cache_' + id);
    await Store.del('outbox_' + id);
    await Store.del('last_user');
    await onSignedOut();
    return;
  }
  localStorage.removeItem(USER_KEY);
  user = null;
  renderAuth();
  route();
}

function showLoginMsg(msg, isError){
  $('loginMsg').hidden = !msg;
  $('loginMsg').textContent = msg;
  $('loginMsg').classList.toggle('error', !!isError);
}

function openLogin(then){
  afterLogin = then || null;
  $('loginGoogle').hidden = !CLOUD;
  $('loginForm').hidden = CLOUD;
  if(!CLOUD){
    $('loginName').value = user ? user.name : '';
    $('loginEmail').value = user ? (user.email || '') : '';
  }
  showLoginMsg('');
  $('googleBtn').disabled = false;
  openSheet('loginSheet');
  if(!CLOUD) setTimeout(() => $('loginName').focus(), 50);
}

function requireLogin(then){
  if(user){ then(); return; }
  toast('Log in to continue');
  openLogin(then);
}

function finishLogin(){
  closeSheet('loginSheet');
  renderAuth();
  toast(`Welcome, ${user.name}!`);
  const next = afterLogin; afterLogin = null;
  if(next) next(); else route();
}

// Offline mode only: no accounts, just a name.
$('loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = cleanName($('loginName').value);
  if(!name) return;
  user = { name, email: $('loginEmail').value.trim() };
  save(USER_KEY, user);
  // Splits made before logging in become yours.
  Object.keys(splits).forEach(id => { splits[id] = adoptGuestSplit(splits[id], name); });
  persistSplits();
  finishLogin();
});

// Swap the "Me" placeholder for your real name everywhere in a split.
function adoptGuestSplit(split, name){
  const swap = n => n === GUEST_NAME ? name : n;
  const s = JSON.parse(JSON.stringify(split));
  s.members = dedupe(s.members.map(swap));
  s.createdBy = swap(s.createdBy);
  s.updatedBy = swap(s.updatedBy);
  s.entries.forEach(e => {
    e.paidBy = swap(e.paidBy);
    e.addedBy = swap(e.addedBy);
    e.updatedBy = swap(e.updatedBy);
    e.splitAmong = dedupe(e.splitAmong.map(swap));
  });
  return s;
}

// Google sign-in leaves the page and comes back to the site root signed in;
// onAuthStateChange → onSignedIn() then returns to the remembered screen.
$('googleBtn').onclick = async function(){
  this.disabled = true;
  showLoginMsg('');
  rememberReturn();
  try{ await Cloud.signInWithGoogle(); }
  catch(err){
    this.disabled = false;
    showLoginMsg(/provider is not enabled/i.test(err.message)
      ? 'Google sign-in isn’t switched on for this app yet.'
      : err.message, true);
  }
};

// Sign-in redirects land on the site root; remember where to go back to afterwards.
const RETURN_KEY = 'se_return';
function rememberReturn(){ try{ localStorage.setItem(RETURN_KEY, location.hash || '#/'); } catch(_){} }
function takeReturn(){
  try{ const h = localStorage.getItem(RETURN_KEY); localStorage.removeItem(RETURN_KEY); return h; }
  catch(_){ return null; }
}

/* ---------------- SHEETS / TOAST ---------------- */
function openSheet(id){ $(id).hidden = false; document.body.classList.add('no-scroll'); }
function closeSheet(id){
  $(id).hidden = true;
  if(id === 'confirmSheet' && confirmResolve) settleConfirm(false);   // ✕, backdrop or Esc = cancel
  if(document.querySelectorAll('.sheet-backdrop:not([hidden])').length === 0) document.body.classList.remove('no-scroll');
}
document.addEventListener('click', (e) => {
  const closer = e.target.closest('[data-close-sheet]');
  if(closer){ closeSheet(closer.closest('.sheet-backdrop').id); return; }
  if(e.target.classList && e.target.classList.contains('sheet-backdrop')) closeSheet(e.target.id);
});
document.addEventListener('keydown', (e) => {
  if(e.key !== 'Escape') return;
  document.querySelectorAll('.sheet-backdrop:not([hidden])').forEach(s => closeSheet(s.id));
});

// Pull a sheet down to close it: drag from the header anywhere, or from the body once it's scrolled to the top.
let sheetDrag = null;
document.addEventListener('touchstart', (e) => {
  const sheet = e.target.closest('.sheet');
  if(!sheet || e.touches.length !== 1) return;
  const body = e.target.closest('.sheet-body');
  if(body && body.scrollTop > 0) return;
  sheetDrag = { sheet, y0: e.touches[0].clientY, t0: Date.now(), dy: 0, active: false };
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if(!sheetDrag) return;
  const dy = e.touches[0].clientY - sheetDrag.y0;
  if(!sheetDrag.active){
    if(dy < -4){ sheetDrag = null; return; }   // pushing up = normal scrolling
    if(dy < 8) return;
    sheetDrag.active = true;
    sheetDrag.sheet.style.transition = 'none';
  }
  e.preventDefault();
  sheetDrag.dy = Math.max(0, dy - 8);
  sheetDrag.sheet.style.transform = `translateY(${sheetDrag.dy}px)`;
}, { passive: false });
document.addEventListener('touchend', () => {
  if(!sheetDrag) return;
  const { sheet, dy, t0, active } = sheetDrag;
  sheetDrag = null;
  if(!active) return;
  const fling = dy > 40 && dy / (Date.now() - t0) > 0.6;   // quick flick
  sheet.style.transition = 'transform .2s ease';
  if(dy > sheet.offsetHeight * 0.25 || dy > 140 || fling){
    sheet.style.transform = 'translateY(100%)';
    setTimeout(() => {
      closeSheet(sheet.closest('.sheet-backdrop').id);
      sheet.style.transition = sheet.style.transform = '';
    }, 200);
  } else {
    sheet.style.transform = '';
    setTimeout(() => { sheet.style.transition = ''; }, 200);
  }
});
document.addEventListener('touchcancel', () => {
  if(!sheetDrag) return;
  sheetDrag.sheet.style.transition = sheetDrag.sheet.style.transform = '';
  sheetDrag = null;
});

let toastTimer;
function toast(msg){
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

/* ---------------- ROUTER ---------------- */
let currentView = 'home';
function showView(name, keepScroll){
  const changed = currentView !== name;
  currentView = name;
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  document.querySelector('footer.foot').hidden = name !== 'home';
  document.body.classList.toggle('on-home', name === 'home');
  // Header back button goes one level up: split -> all splits -> home.
  const up = { splits: '#/', split: '#/splits', import: '#/',
    new: editingSplitId ? `#/split/${encodeURIComponent(editingSplitId)}` : '#/' }[name];
  $('topBack').hidden = !up;
  if(up) $('topBack').href = up;
  if(!keepScroll || changed) window.scrollTo(0, 0);
}

function route(){
  const hash = location.hash.replace(/^#\/?/, '');
  const [page, ...rest] = hash.split('/');
  const arg = rest.join('/');
  document.querySelectorAll('.sheet-backdrop:not([hidden])').forEach(s => closeSheet(s.id));

  if(page === 'join' && arg) return renderJoin(arg);
  if(cloudLoading && ['split', 'edit'].includes(page)) return renderLoading();
  // A split made before logging in gets a new id once it's uploaded.
  if(page === 'split' && !getSplit(arg) && idRemap[arg]) return location.replace(`#/split/${encodeURIComponent(idRemap[arg])}`);
  if(page === 'splits') return renderSplitList();
  if(page === 'new') return renderSplitForm(null);
  if(page === 'edit' && getSplit(arg)) return renderSplitForm(arg);
  if(page === 'split' && getSplit(arg)) return renderSplitDetail(arg);
  if(page === 'import' && arg) return renderImport(arg);
  if(page && page !== '') { location.hash = '#/'; return; }
  renderHome();
}
window.addEventListener('hashchange', route);

function renderLoading(){
  $('splitList').innerHTML = '<div class="loading-note">Loading your splits…</div>';
  showView('splits');
}

/* ---------------- HOME ---------------- */
function renderHome(){
  const count = Object.keys(splits).length;
  $('homeGreeting').textContent = user ? `Hey ${user.name}, split it fairly.` : 'Split every bill, fairly.';
  $('homeHello').textContent = user ? `Hey ${user.name.split(' ')[0]} 👋` : 'Hey there 👋';
  $('homeSplitCount').textContent = count ? `${count} split${count > 1 ? 's' : ''} saved →` : 'Nothing yet — create your first one';
  showView('home');
}

/* ---------------- SPLIT LIST ---------------- */
/* --- favourites (kept on this device) --- */
const FAV_KEY = 'se_favs';
let favourites = new Set(load(FAV_KEY, []));
function isFavourite(id){ return favourites.has(id); }
function setFavourite(id, on){
  if(on) favourites.add(id); else favourites.delete(id);
  save(FAV_KEY, [...favourites]);
}

// Share / star / delete buttons sit inside the card link, so stop them from opening the split.
$('splitList').addEventListener('click', e => {
  const share = e.target.closest('[data-share]');
  const fav = e.target.closest('[data-fav]');
  const del = e.target.closest('[data-del]');
  if(!share && !fav && !del) return;
  e.preventDefault();
  e.stopPropagation();
  if(share){
    shareSplit(getSplit(share.dataset.share));
  } else if(fav){
    const on = !isFavourite(fav.dataset.fav);
    setFavourite(fav.dataset.fav, on);
    toast(on ? '★ Added to favourites' : 'Removed from favourites');
    renderSplitList(true);
  } else {
    deleteSplitAsk(del.dataset.del);
  }
});

function renderSplitList(keepScroll){
  if(cloudLoading){ renderLoading(); return; }
  // Favourites first, then most recently changed.
  const list = Object.values(splits).sort((a, b) => (isFavourite(b.id) - isFavourite(a.id)) || (b.updatedAt - a.updatedAt));
  const box = $('splitList');
  if(list.length === 0){
    box.innerHTML = `<div class="list-empty">
      <p>No splits yet. Create one for your next trip or party.</p>
      <a href="#/new" class="btn-primary btn-link" style="padding:11px 20px;">＋ Create new split</a>
    </div>`;
  } else {
    box.innerHTML = list.map(s => {
      const entries = liveEntries(s);
      const spent = entries.filter(e => e.sign < 0 && !isTransfer(e)).reduce((t, e) => t + e.amount, 0);
      const fav = isFavourite(s.id);
      const leaving = !localMode() && s.role !== 'owner';
      return `<a class="split-card ${fav ? 'is-fav' : ''}" href="#/split/${encodeURIComponent(s.id)}">
        <div class="split-card-top">
          <span class="hint" style="margin:0;">${s.collaborators > 1 ? `👥 shared · ` : ''}${formatDay(s.createdAt)}</span>
          <span class="card-actions">
            <button type="button" class="card-btn share-btn" data-share="${s.id}" title="Share split" aria-label="Share split">↗</button>
            <button type="button" class="card-btn fav-btn ${fav ? 'on' : ''}" data-fav="${s.id}" title="${fav ? 'Remove from favourites' : 'Add to favourites'}" aria-pressed="${fav}">${fav ? '★' : '☆'}</button>
            <button type="button" class="card-btn del-btn" data-del="${s.id}" title="${leaving ? 'Leave split' : 'Delete split'}">🗑</button>
          </span>
        </div>
        <div class="split-card-name">${escapeHtml(s.name)}</div>
        ${s.location ? `<div class="split-card-loc">📍 ${escapeHtml(s.location)}</div>` : ''}
        <div class="split-card-foot">
          <span>${s.members.length} ${s.members.length === 1 ? 'person' : 'people'} · ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}</span>
          <span class="split-card-total">${escapeHtml(s.currency)}${formatNum(spent)}</span>
        </div>
      </a>`;
    }).join('');
  }
  showView('splits', keepScroll);
}

/* ---------------- CREATE / EDIT SPLIT ---------------- */
let draftGeo = null;
let editingSplitId = null;

function renderSplitForm(splitId){
  editingSplitId = splitId;
  const s = splitId ? getSplit(splitId) : null;
  $('newTitle').textContent = s ? 'Edit details' : 'New split';
  $('splitSubmitBtn').textContent = s ? 'Save changes' : 'Create split →';
  $('splitName').value = s ? s.name : '';
  $('splitLocation').value = s ? (s.location || '') : '';
  draftGeo = s ? s.geo : null;
  renderGeoInfo('splitGeoInfo', draftGeo);
  showView('new');
}

$('splitGeoBtn').onclick = () => captureGeo($('splitGeoBtn'), $('splitLocation'), 'splitGeoInfo', g => { draftGeo = g; });
attachPlaceSuggest($('splitLocation'), {
  onPick: g => { draftGeo = g; renderGeoInfo('splitGeoInfo', g); },
  onType: () => { draftGeo = null; renderGeoInfo('splitGeoInfo', null); }
});

$('splitForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('splitName').value.trim();
  if(!name){ $('splitName').focus(); return; }

  if(editingSplitId){
    const s = getSplit(editingSplitId);
    Object.assign(s, {
      name,
      location: $('splitLocation').value.trim(), geo: draftGeo
    });
    touch(s);
    await push({ type: 'saveSplitMeta', splitId: s.id });
    toast('Details saved');
    location.hash = `#/split/${encodeURIComponent(s.id)}`;
    return;
  }

  const now = Date.now();
  const s = {
    id: newId('s'),
    name,
    type: 'Other',   // splits no longer have a type; the column just needs a value
    currency: DEFAULT_CURRENCY,
    location: $('splitLocation').value.trim(),
    geo: draftGeo,
    members: [me()],   // you; add others from the split's People section
    payModes: DEFAULT_PAY_MODES.slice(),
    entries: [],
    createdBy: me(),
    createdAt: now,
    updatedAt: now,
    updatedBy: me()
  };
  if(!localMode()) Object.assign(s, { cloud: true, role: 'owner', collaborators: 1 });
  splits[s.id] = s;
  const btn = $('splitSubmitBtn');
  btn.disabled = true;
  const ok = await push({ type: 'createSplit', splitId: s.id });
  btn.disabled = false;
  if(!ok){ delete splits[s.id]; return; }
  // Pick up server-made fields (invite code) once it's really saved.
  if(!localMode() && !outbox.length) refreshSplit(s.id);
  toast('Split created');
  location.hash = `#/split/${encodeURIComponent(s.id)}`;
});

/* ---------------- SPLIT DETAIL ---------------- */
let currentSplitId = null;
function cur(){ return getSplit(currentSplitId); }

// The Entries header sticks just below the top bar, whose height changes (notch, wrapping).
(() => {
  const bar = document.querySelector('.topbar');
  if(!bar) return;
  const set = () => document.documentElement.style.setProperty('--topbar-h', bar.offsetHeight + 'px');
  set();
  if(window.ResizeObserver) new ResizeObserver(set).observe(bar);
})();

// Settle up opens in a popup: for every entry, or only the ticked ones.
let settleScope = null;   // Set of entry ids, or null for everything
function openSettle(selectedOnly){
  settleScope = selectedOnly && selectedEntries.size ? new Set(selectedEntries) : null;
  renderSettlement();
  openSheet('settleSheet');
}

/* --- note at the top of a split: read-only on the page, edited in a bottom popup --- */
function renderNote(s){
  const v = (s.note || '').trim();
  $('noteView').textContent = v || 'No note yet. Tap ✎ to add one.';
  $('noteView').classList.toggle('is-empty', !v);
}
$('noteEditBtn').onclick = () => {
  const s = cur();
  if(!s) return;
  $('splitNote').value = s.note || '';
  openSheet('noteSheet');
  setTimeout(() => { const t = $('splitNote'); t.focus(); t.setSelectionRange(t.value.length, t.value.length); }, 80);
};
$('noteClearBtn').onclick = () => { $('splitNote').value = ''; $('splitNote').focus(); };
$('noteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const s = cur();
  if(!s) return;
  const v = $('splitNote').value.trim();
  closeSheet('noteSheet');
  if((s.note || '') === v) return;
  s.note = v;
  touch(s);
  renderNote(s);
  if(await push({ type: 'saveSplitMeta', splitId: s.id })) toast(v ? 'Note saved' : 'Note cleared');
});

function renderSplitDetail(id, keepScroll){
  // Reset filters when opening another split or arriving from outside it
  // (returning from "Details" keeps them as they were).
  const opening = id !== currentSplitId || !['split', 'new'].includes(currentView);
  if(opening){ resetEntryFilters(); selectedEntries.clear(); }
  currentSplitId = id;
  const s = cur();
  if(opening) loadAvatars(s);
  $('detailName').textContent = s.name;
  // Travel | 6 Oct 2026 | 4 people | 📍 Purulia, West Bengal
  const meta = [
    `<span>${formatDay(s.createdAt)}</span>`,
    `<span>${s.members.length} ${s.members.length === 1 ? 'person' : 'people'}</span>`
  ];
  if(s.location){
    meta.push(s.geo
      ? `<a href="${mapUrl(s.geo)}" target="_blank" rel="noopener">📍 ${escapeHtml(s.location)}</a>`
      : `<span>📍 ${escapeHtml(s.location)}</span>`);
  } else if(s.geo){
    meta.push(`<a href="${mapUrl(s.geo)}" target="_blank" rel="noopener">📍 ${s.geo.lat.toFixed(4)}, ${s.geo.lng.toFixed(4)}</a>`);
  }
  $('detailMeta').innerHTML = meta.join('');
  renderNote(s);
  renderMembers();
  renderEntries();
  renderSettlement();
  showView('split', keepScroll);
}

/* --- members --- */
function renderMembers(){
  const s = cur();
  // Tooltip: name, and their email on the next line if they have one.
  const tip = m => escapeHtml(personInfo(s, m).email ? `${m}\n${personInfo(s, m).email}` : m);
  $('detailMembers').innerHTML = s.members.map(m => `
    <div class="chip person-chip" data-person="${escapeHtml(m)}" data-tip="${tip(m)}" title="${tip(m)}">
      ${personAvatar(m)}
      <span class="chip-name">${escapeHtml(m)}</span>
      ${m === me() ? '<span class="you">YOU</span>' : ''}
    </div>`).join('') +
    `<button type="button" class="add-person" data-add-person title="Add person" aria-label="Add person">
      <span class="add-person-circle" aria-hidden="true">＋</span>Add</button>`;
}

// Phones, view mode: 👁 shows everyone's name under their photo.
$('peopleToggle').onclick = function(){
  const open = this.closest('.people-card').classList.toggle('names-open');
  this.setAttribute('aria-pressed', open);
  this.title = open ? 'Hide names' : 'Show names';
};

/* --- profile photos --- */
let splitAvatars = {};   // lower-cased name -> photo URL, for the open split

async function loadAvatars(s){
  splitAvatars = {};
  if(!CLOUD || !user) return;
  let people;
  try{ people = await Cloud.splitPeople(s); }
  catch(_){ return; }   // photos are a nice-to-have
  people.forEach(p => { if(p.avatar) splitAvatars[p.name.toLowerCase()] = p.avatar; });
  if(currentSplitId === s.id) await syncPeopleByEmail(s, people);
  if(currentSplitId === s.id && currentView === 'split'){ renderMembers(); renderEntries(); }
}

function avatarUrlFor(name){
  if(user && user.avatar && name === user.name) return user.avatar;
  return splitAvatars[name.toLowerCase()] || '';
}

// Photo if we have one, otherwise the first letter on a colour picked from the name.
// The letter sits underneath, so a photo that fails to load falls back to it.
function personAvatar(name){
  const url = avatarUrlFor(name);
  let hash = 0;
  for(const ch of name) hash = (hash * 31 + ch.codePointAt(0)) % 360;
  return `<span class="p-avatar" style="--hue:${hash}">${escapeHtml(name.trim().charAt(0).toUpperCase())}${url
    ? `<img src="${escapeHtml(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}</span>`;
}

function addMember(split, rawName){
  const name = cleanName(rawName);
  if(!name) return null;
  const existing = split.members.find(m => m.toLowerCase() === name.toLowerCase());
  if(existing) return existing;
  split.members.push(name);
  touch(split);
  return name;
}

// Add any names not yet in the split (locally right away, then on the server).
async function ensurePeople(s, names){
  const fresh = names.map(cleanName).filter(n => n && !hasName(s.members, n));
  dedupe(fresh).forEach(n => addMember(s, n));
  if(localMode()){ if(fresh.length) persistSplits(); return true; }
  for(const n of dedupe(fresh)){
    if(!await push({ type: 'addPerson', splitId: s.id, name: n })) return false;
  }
  return true;
}

/* --- add / edit a person: name + optional email --- */
// With an email the split is shared with them; if they already use SplitEasy their
// name and photo fill in, and if not, they're linked when they sign up with that email.
function personInfo(s, name){ return (s && s.people && s.people[name]) || {}; }
function isEmail(v){ return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v || '').trim()); }

let personEditing = null;   // name being edited, or null when adding
let personFound = null;     // { name, avatar } when the typed email has an account
let lookupTimer, lookupSeq = 0;

function openPersonSheet(name){
  const s = cur();
  personEditing = name || null;
  personFound = null;
  $('personTitle').textContent = name ? 'Edit person' : 'Add person';
  $('personSaveBtn').textContent = name ? 'Save' : 'Add person';
  $('personPhoto').innerHTML = name ? personAvatar(name) : '';
  $('personPhoto').hidden = !name;
  $('personDeleteBtn').hidden = !name;
  $('personName').value = name || '';
  $('personEmail').value = name ? (personInfo(s, name).email || '') : '';
  $('personLookup').hidden = true;
  $('personEmailHint').hidden = false;
  openSheet('personSheet');
  if(!name) setTimeout(() => $('personName').focus(), 60);
}

function showLookup(html, cls){
  $('personLookup').innerHTML = html;
  $('personLookup').className = 'person-lookup ' + (cls || '');
  $('personLookup').hidden = !html;
  $('personEmailHint').hidden = !!html;
}

// Typing an email: is this person already on SplitEasy?
$('personEmail').addEventListener('input', () => {
  clearTimeout(lookupTimer);
  const seq = ++lookupSeq;
  const email = $('personEmail').value.trim().toLowerCase();
  if(personFound && $('personName').value === personFound.name) $('personName').value = '';
  personFound = null;
  if(!isEmail(email)){ showLookup(''); return; }
  if(localMode()){ showLookup('🔒 Log in to share the split by email — their name stays as you type it.', 'muted'); return; }
  if(email === (user.email || '').toLowerCase()){ showLookup('That’s you — you’re already in this split.', 'muted'); return; }
  showLookup('Checking…', 'muted');
  lookupTimer = setTimeout(async () => {
    let found;
    try{ found = await Cloud.findUser(email); } catch(_){ found = undefined; }
    if(seq !== lookupSeq) return;
    if(found){
      personFound = found;
      $('personName').value = cleanName(found.name);
      showLookup(`${foundAvatar(found)}<span><strong>${escapeHtml(found.name)}</strong> is on SplitEasy — name and photo filled in</span>`, 'found');
    } else if(found === null){
      showLookup('✉ Not on SplitEasy yet — add their name below. They’ll join this split when they sign up with this email.', 'missing');
    } else {
      showLookup('');
    }
  }, 350);
});

function foundAvatar(found){
  return `<span class="p-avatar">${escapeHtml(found.name.charAt(0).toUpperCase())}${found.avatar
    ? `<img src="${escapeHtml(found.avatar)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}</span>`;
}

$('personForm').addEventListener('submit', async e => {
  e.preventDefault();
  const s = cur();
  const name = cleanName($('personName').value);
  const email = $('personEmail').value.trim().toLowerCase();
  if(!name){ toast('Enter their name'); $('personName').focus(); return; }
  if(email && !isEmail(email)){ toast('That email doesn’t look right'); $('personEmail').focus(); return; }
  if(email && email === (user && user.email || '').toLowerCase()){ toast('That’s your email'); return; }
  const from = personEditing;
  const clash = s.members.find(m => m !== from && m.toLowerCase() === name.toLowerCase());
  if(clash && !from){ toast(`${clash} is already in the group`); return; }
  if(clash && !confirm(`"${clash}" already exists. Merge "${from}" into "${clash}"?`)) return;
  const usedBy = email && s.members.find(m => m !== from && m !== clash && (personInfo(s, m).email || '') === email);
  if(usedBy){ toast(`${usedBy} already has that email`); return; }

  const btn = $('personSaveBtn');
  btn.disabled = true;
  try{
    let target = name;
    if(!from){
      if(!await ensurePeople(s, [name])) return;
    } else if(clash || name !== from){
      target = clash || name;
      if(!await renameEverywhere(s, from, target)) return;
    }
    // Remember their email with the split.
    const before = personInfo(s, target).email || '';
    const people = { ...(s.people || {}) };
    if(email) people[target] = { ...(people[target] || {}), email };
    else delete people[target];
    s.people = people;
    touch(s);
    await push({ type: 'saveSplitMeta', splitId: s.id });
    if(personFound && personFound.avatar) splitAvatars[target.toLowerCase()] = personFound.avatar;
    // Share the split with that email (they get access now, or when they sign up).
    let shared = false;
    if(email && email !== before && !localMode()){
      try{ await Cloud.invite(s, email); shared = true; } catch(err){ toast(err.message); }
    }
    closeSheet('personSheet');
    renderSplitDetail(s.id, true);
    toast(from ? `${target} updated` : `${target} added${shared ? ' — the split is shared with them' : ''}`);
  } finally {
    btn.disabled = false;
  }
});

// Anyone in People whose email belongs to someone who has joined: show them under their
// real name everywhere (People, "paid by", shares) — which also brings their photo.
async function syncPeopleByEmail(s, accounts){
  const people = s.people || {};
  for(const acc of accounts){
    if(!acc.email || !acc.name) continue;
    const entry = s.members.find(m => (people[m] && people[m].email || '').toLowerCase() === acc.email);
    if(!entry || entry === acc.name) continue;
    const target = s.members.find(m => m !== entry && m.toLowerCase() === acc.name.toLowerCase()) || cleanName(acc.name);
    if(await renameEverywhere(s, entry, target)) await push({ type: 'saveSplitMeta', splitId: s.id });
  }
}

// Tap ＋ to add someone; tap a person to edit their name / email, or delete them.
$('detailMembers').addEventListener('click', (e) => {
  if(e.target.closest('[data-add-person]')){ openPersonSheet(null); return; }
  const chip = e.target.closest('[data-person]');
  if(chip) openPersonSheet(chip.dataset.person);
});
$('personDeleteBtn').onclick = () => { closeSheet('personSheet'); removeMember(cur(), personEditing); };

// Rename (or merge) a person everywhere: People, "paid by", shares and their email.
async function renameEverywhere(s, from, to){
  s.members = dedupe(s.members.map(m => m === from ? to : m));
  s.entries.forEach(en => {
    let changed = false;
    if(en.paidBy === from){ en.paidBy = to; changed = true; }
    if(en.splitAmong.includes(from)){ en.splitAmong = dedupe(en.splitAmong.map(n => n === from ? to : n)); changed = true; }
    if(changed) touch(en);
  });
  if(s.people && s.people[from]){
    s.people = { ...s.people, [to]: { ...s.people[from], ...(s.people[to] || {}) } };
    delete s.people[from];
  }
  touch(s);
  return push({ type: 'renamePerson', splitId: s.id, from, to });
}

async function removeMember(s, name){
  const entries = liveEntries(s);
  const paid = entries.filter(e => e.paidBy === name).length;
  if(paid){
    alert(`${name} paid for ${paid} entr${paid === 1 ? 'y' : 'ies'}. Change "Paid by" on those first, or use "Change name" to merge them into someone else.`);
    return;
  }
  const receivedFrom = entries.filter(e => isTransfer(e) && e.splitAmong.includes(name)).length;
  if(receivedFrom){
    alert(`${name} received money in ${receivedFrom} “Sent money” entr${receivedFrom === 1 ? 'y' : 'ies'}. Delete or change those first, or use "Change name" to merge them into someone else.`);
    return;
  }
  const inSplits = entries.filter(e => e.splitAmong.includes(name)).length;
  const ok = await confirmDialog({
    icon: '🗑️',
    title: `Delete ${name}?`,
    message: inSplits
      ? `They'll be taken out of ${inSplits} entr${inSplits === 1 ? 'y' : 'ies'} and those costs re-shared among the rest.`
      : 'They’ll be removed from this split.',
    confirmLabel: 'Delete'
  });
  if(!ok) return;
  s.members = s.members.filter(m => m !== name);
  s.entries.forEach(en => {
    if(en.splitAmong.includes(name)){ en.splitAmong = en.splitAmong.filter(n => n !== name); touch(en); }
  });
  if(s.people && s.people[name]){ s.people = { ...s.people }; delete s.people[name]; }
  touch(s);
  renderSplitDetail(s.id, true);
  await push({ type: 'removePerson', splitId: s.id, name });
  if(s.people) push({ type: 'saveSplitMeta', splitId: s.id });
}

/* --- entries table --- */
function sortedEntries(s){
  return liveEntries(s).slice().sort((a, b) => (a.datetime || '').localeCompare(b.datetime || '') || a.createdAt - b.createdAt);
}

// Search / filter / sort for the entries list (filters reset per split, sort is kept).
// Sl No. is an entry's place in date order, so it stays the same whatever is sorted or filtered.
let daysOnly = false;   // 🗓️ icon: only one total row per day, tap again for the full list
let entryQuery = '', entrySort = 'sl', entrySortDir = 1;   // 1 = ascending, -1 = descending
let fPaidBy = new Set(), fPayVia = new Set(), fCat = new Set(), fShow = 'all';   // empty set = everyone / every method
let slNo = new Map();   // entry id -> 1, 2, 3…

function resetEntryFilters(){
  entryQuery = ''; fPaidBy = new Set(); fPayVia = new Set(); fCat = new Set(); fShow = 'all';
  $('entrySearch').value = '';
}
function filterCount(){ return (fPaidBy.size ? 1 : 0) + (fPayVia.size ? 1 : 0) + (fCat.size ? 1 : 0) + (fShow !== 'all' ? 1 : 0); }

function filteredEntries(s, all){
  const q = entryQuery.trim().toLowerCase();
  const list = all.filter(e =>
    (!fPaidBy.size || fPaidBy.has(e.paidBy)) &&
    (!fPayVia.size || fPayVia.has(e.payVia || '')) &&
    (!fCat.size || fCat.has(catName(e) || 'None')) &&
    (fShow === 'all' || (fShow === 'everyone') === s.members.every(m => e.splitAmong.includes(m))) &&
    (!q || [e.purpose, e.note, e.paidBy, e.payVia, catName(e), String(e.amount)].some(v => (v || '').toLowerCase().includes(q))));
  // `all` is in Sl No. order; sorts are stable, so ties keep it.
  const cmp = {
    sl: (a, b) => slNo.get(a.id) - slNo.get(b.id),
    time: (a, b) => (a.datetime || '').localeCompare(b.datetime || ''),
    name: (a, b) => a.paidBy.localeCompare(b.paidBy, undefined, { sensitivity: 'base' }),
    amount: (a, b) => a.amount - b.amount,
    cat: (a, b) => (catName(a) || '\uffff').localeCompare(catName(b) || '\uffff', undefined, { sensitivity: 'base' }),
    via: (a, b) => (a.payVia || '\uffff').localeCompare(b.payVia || '\uffff', undefined, { sensitivity: 'base' })
  }[entrySort];
  if(cmp) list.sort((a, b) => entrySortDir * cmp(a, b));
  return list;
}

$('dayToggle').onclick = () => { daysOnly = !daysOnly; renderEntries(); };
function renderEntryTools(all){
  $('dayToggle').classList.toggle('on', daysOnly);
  $('dayToggle').setAttribute('aria-pressed', daysOnly);
  $('dayToggle').title = daysOnly ? 'Showing day totals only. Tap to show all entries' : "Show only each day's total";
  $('entryTools').hidden = $('entrySortBar').hidden = all.length < 2;
  const sorted = entrySort !== 'sl' || entrySortDir !== 1;   // anything but the default Sl No. ▲
  $('entrySortReset').classList.toggle('is-off', !sorted);   // keeps its space, so the labels never shift
  $('entrySortReset').tabIndex = sorted ? 0 : -1;
  $('sortCurrency').textContent = cur().currency;
  document.querySelectorAll('[data-sort]').forEach(b => {
    b.classList.toggle('on', b.dataset.sort === entrySort);
    b.classList.toggle('desc', b.dataset.sort === entrySort && entrySortDir < 0);
  });
  const n = filterCount();
  $('entryFilterCount').hidden = !n;
  $('entryFilterCount').textContent = n;
  $('entryFilterBtn').classList.toggle('on', !!n);
}

$('entrySearch').addEventListener('input', function(){ entryQuery = this.value; renderEntries(); });
// Tap Sl No. / Name / Time / Amount (or a desktop column header) to sort by it; tap again to flip ▲ / ▼.
document.addEventListener('click', e => {
  const b = e.target.closest('#view-split [data-sort]');
  if(!b) return;
  entrySortDir = b.dataset.sort === entrySort ? -entrySortDir : 1;
  entrySort = b.dataset.sort;
  renderEntries();
});
$('entrySortReset').onclick = () => { entrySort = 'sl'; entrySortDir = 1; renderEntries(); };
$('entryFilterNote').addEventListener('click', e => {
  if(e.target.closest('[data-clear-filter]')){ resetEntryFilters(); renderEntries(); }
});

/* --- filter popup: changes apply straight away --- */
function renderFilterSheet(){
  const s = cur();
  const all = liveEntries(s);
  const chip = (attr, v, on, label) =>
    `<button type="button" class="f-chip ${on ? 'on' : ''}" ${attr}="${escapeHtml(v)}">${escapeHtml(label || v)}</button>`;
  const payers = dedupe(s.members.concat(all.map(e => e.paidBy))).filter(p => all.some(e => e.paidBy === p));
  const methods = dedupe(all.map(e => e.payVia).filter(Boolean));
  $('fPaidBy').innerHTML = payers.map(p => chip('data-paid', p, fPaidBy.has(p))).join('') || '<span class="hint">No one yet</span>';
  $('fPayVia').innerHTML = methods.map(m => chip('data-via', m, fPayVia.has(m))).join('') || '<span class="hint">No methods yet</span>';
  const catsIn = dedupe(all.map(e => catName(e) || 'None'));
  const order = CATEGORIES.map(c => c.id).concat(['Sent money', 'None']);
  catsIn.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  $('fCategory').innerHTML = catsIn.map(k => chip('data-cat', k, fCat.has(k), `${k === 'Sent money' ? '💸' : catIcon(k)} ${k === 'None' ? 'No category' : k}`.trim())).join('') || '<span class="hint">No entries yet</span>';
  document.querySelectorAll('#fShow [data-show]').forEach(b => b.classList.toggle('on', b.dataset.show === fShow));
  const shown = filteredEntries(s, sortedEntries(s)).length;
  $('fShowBtn').textContent = `Show ${shown} entr${shown === 1 ? 'y' : 'ies'}`;
}
$('entryFilterBtn').onclick = () => { renderFilterSheet(); openSheet('filterSheet'); };
$('filterSheet').addEventListener('click', e => {
  const paid = e.target.closest('[data-paid]'), via = e.target.closest('[data-via]'), cat = e.target.closest('[data-cat]'), show = e.target.closest('[data-show]');
  const toggle = (set, v) => { set.has(v) ? set.delete(v) : set.add(v); };
  if(paid) toggle(fPaidBy, paid.dataset.paid);
  else if(via) toggle(fPayVia, via.dataset.via);
  else if(cat) toggle(fCat, cat.dataset.cat);
  else if(show) fShow = show.dataset.show;
  else return;
  renderFilterSheet();
  renderEntries();
});
$('fClearBtn').onclick = () => { fPaidBy = new Set(); fPayVia = new Set(); fCat = new Set(); fShow = 'all'; renderFilterSheet(); renderEntries(); };
$('fShowBtn').onclick = () => closeSheet('filterSheet');

function renderEntries(){
  const s = cur();
  const all = sortedEntries(s);
  slNo = new Map(all.map((e, i) => [e.id, i + 1]));
  // Drop filters for people / methods that no longer have entries.
  fPaidBy = new Set([...fPaidBy].filter(p => all.some(e => e.paidBy === p)));
  fPayVia = new Set([...fPayVia].filter(m => all.some(e => e.payVia === m)));
  fCat = new Set([...fCat].filter(k => all.some(e => (catName(e) || 'None') === k)));
  const entries = filteredEntries(s, all);
  const body = $('entryBody');
  const c = escapeHtml(s.currency);

  renderEntryTools(all);
  const filtering = all.length && (entryQuery.trim() || filterCount());
  $('entryFilterNote').hidden = !filtering;
  $('entryFilterNote').innerHTML = filtering
    ? `${entries.length ? `Showing ${entries.length} of ${all.length}` : 'No entries match'} · <button type="button" class="btn-link-text" data-clear-filter>Clear</button>`
    : '';
  // Small total under "Entries" — of what's shown, so it follows search / filters.
  const spent = entries.filter(e => e.sign < 0 && !isTransfer(e)).reduce((t, e) => t + e.amount, 0);
  const recv = entries.filter(e => e.sign > 0).reduce((t, e) => t + e.amount, 0);
  const sentTotal = entries.filter(isTransfer).reduce((t, e) => t + e.amount, 0);
  $('entriesTotal').innerHTML = entries.length
    ? `Total <b>${c}${formatNum(spent)}</b>${recv ? ` · received <b>${c}${formatNum(recv)}</b>` : ''}${sentTotal ? ` · sent between people <b>${c}${formatNum(sentTotal)}</b>` : ''}${filtering ? ' <span class="muted">(filtered)</span>' : ''}`
    : '';
  $('entryEmpty').style.display = all.length ? 'none' : 'block';
  $('entryTable').style.display = entries.length ? '' : 'none';

  // Ticked entries that are deleted or filtered out drop out of the selection.
  visibleEntries = entries;
  selectedEntries = new Set(entries.filter(e => selectedEntries.has(e.id)).map(e => e.id));
  renderSelectionBar();

  // Like an expense manager: a header per day with that day's total. Only when sorted by # or time.
  const byDay = entrySort === 'sl' || entrySort === 'time';
  const dayKey = e => String(e.datetime || '').slice(0, 10);
  const dayTotal = {}, dayCount = {};
  entries.forEach(e => {
    const k = dayKey(e);
    dayCount[k] = (dayCount[k] || 0) + 1;
    if(e.sign < 0 && !isTransfer(e)) dayTotal[k] = (dayTotal[k] || 0) + e.amount;
  });
  const dayRowHtml = (k, only) => `<tr class="day-row${only ? ' only' : ''}"><td colspan="8"><span class="day-name">${escapeHtml(dayLabel(k))}</span>
        <span class="day-sum"><span class="day-count">${dayCount[k]} entr${dayCount[k] === 1 ? 'y' : 'ies'}</span>
        <b>${c}${formatNum(dayTotal[k] || 0)}</b></span></td></tr>`;
  if(daysOnly){
    // Expense-manager style: newest day first unless you sorted oldest first.
    const keys = Object.keys(dayCount).sort();
    if(!(byDay && entrySortDir > 0)) keys.reverse();
    body.innerHTML = keys.map(k => dayRowHtml(k, true)).join('');
    return;
  }
  // The normal list has no day rows; the 🗓️ icon shows the day totals instead.
  body.innerHTML = entries.map(e => {
    const dayRow = '';
    const xfer = isTransfer(e);
    const excluded = xfer ? [] : s.members.filter(m => !e.splitAmong.includes(m));
    const everyone = !xfer && excluded.length === 0;
    const signCls = xfer ? 'transfer' : (e.sign < 0 ? 'minus' : 'plus');
    const icon = xfer ? '💸' : catIcon(e.category);
    const iconHtml = icon ? `<span class="cat-emoji in-row" title="${escapeHtml(catName(e))}">${icon}</span>` : '';
    const to = xfer ? (e.splitAmong[0] || '') : '';
    const purposeHtml = xfer ? `Sent to ${toChip(to)}` : escapeHtml(e.purpose);
    const [d] = formatDateTime(e.datetime);
    // The list shows the time of day (icon + name); the details popup has the exact time.
    const slot = slotOf((e.datetime || '').slice(11));
    const t = slot ? `<span class="slot-ico">${slot.icon}</span>${slot.name}` : '';
    // Phone card, line 1 is a fixed grid: name | time-of-day icon | Cash/UPI | amount (same columns on every card)
    const slotIco = slot ? `<span class="ck-name">${slot.name}</span><span class="ck-ico">${slot.icon}</span>` : '';
    const viaTxt = e.payVia ? escapeHtml(e.payVia) : '';
    const onBehalf = e.addedBy && e.addedBy !== e.paidBy;
    const picked = selectedEntries.has(e.id);
    return dayRow + `<tr class="row-${signCls}${picked ? ' picked' : ''}" data-id="${e.id}">
      <td class="c-check" data-stop><span class="sl-no">${slNo.get(e.id)}</span><label class="ent-check"><input type="checkbox" data-pick="${e.id}" ${picked ? 'checked' : ''} aria-label="Select ${escapeHtml(e.purpose)}"></label><span class="ck-slot">${slotIco}</span></td>
      <td class="cell-date c-date" data-label="Date">${d}<small>${t}</small></td>
      <td class="num c-amount" data-label="Amount"><span class="amt ${signCls}"${amtSize(amtText(e, c))}>${amtText(e, c)}</span></td>
      <td class="c-purpose" data-label="Purpose"><span class="purpose-wrap">${personAvatar(e.paidBy)}<span class="purpose-text" title="${escapeHtml(e.purpose)}">${iconHtml}${purposeHtml}</span></span></td>
      <td class="c-via ${e.payVia ? '' : 'c-empty'}" data-label="Via">${e.payVia ? `<span class="via-ico">${viaIcon(e.payVia)}</span>${escapeHtml(e.payVia)}` : '—'}</td>
      <td class="c-by" data-label="Paid by">${escapeHtml(e.paidBy)}${onBehalf ? `<span class="sub">added by ${escapeHtml(e.addedBy)}</span>` : ''}</td>
      <td class="cell-note c-note ${e.note ? '' : 'c-empty'}" data-label="Note">${escapeHtml(e.note || '—')}</td>
      <td class="c-split" data-label="Split">${xfer ? `→ ${toChip(to)}` : everyone ? '<span class="split-all">Everyone</span>' : `${e.splitAmong.length} of ${s.members.length}`}
        ${everyone || xfer ? '' : `<span class="excl-note">excl. <span class="excl-names">${excluded.map(escapeHtml).join(', ')}</span></span>`}</td>
      <td class="c-m m-sl">${slNo.get(e.id)}</td>
      <td class="c-m m-avatar">${personAvatar(e.paidBy)}${e.note ? `<span class="av-note" title="${escapeHtml(e.note)}">📝</span>` : ''}</td>
      <td class="c-m m-name">${escapeHtml(e.paidBy)}</td>
      <td class="c-m m-via">${viaTxt}</td>
      <td class="c-m m-purpose">${iconHtml}${purposeHtml}</td>
      <td class="c-m m-split${everyone || xfer ? ' all' : ''}">${xfer ? 'Sent' : everyone ? 'All'
        : excluded.length < e.splitAmong.length ? `Exc ${excluded.length}` : `Inc ${e.splitAmong.length}`}</td>
    </tr>`;
  }).join('');
}

/* --- tick entries to add them up --- */
let selectedEntries = new Set();   // entry ids
let visibleEntries = [];

function renderSelectionBar(){
  const s = cur();
  const picked = visibleEntries.filter(e => selectedEntries.has(e.id));
  $('selectBar').hidden = !picked.length;
  $('settleBtn').textContent = picked.length ? `🤝 Settle ${picked.length} selected` : '🤝 Settle up';
  if(!picked.length) return;
  const c = escapeHtml(s.currency);
  const spent = picked.filter(e => e.sign < 0 && !isTransfer(e)).reduce((t, e) => t + e.amount, 0);
  const recv = picked.filter(e => e.sign > 0).reduce((t, e) => t + e.amount, 0);
  const parts = [];
  if(spent) parts.push(`<span>Total <b class="amt minus">${c}${formatNum(spent)}</b></span>`);
  if(recv) parts.push(`<b class="amt plus">+${c}${formatNum(recv)}</b>`);
  if(spent && recv) parts.push(`<span>net <b class="amt">${c}${formatNum(round2(spent - recv))}</b></span>`);
  $('selectSummary').innerHTML = `<span class="sel-count">${picked.length} selected</span>${parts.join('')}`;
  $('selectAllBtn').hidden = picked.length === visibleEntries.length;
}

$('entryBody').addEventListener('change', e => {
  const box = e.target.closest('[data-pick]');
  if(!box) return;
  if(box.checked) selectedEntries.add(box.dataset.pick);
  else selectedEntries.delete(box.dataset.pick);
  box.closest('tr').classList.toggle('picked', box.checked);
  renderSelectionBar();
});
$('selectAllBtn').onclick = () => { visibleEntries.forEach(e => selectedEntries.add(e.id)); renderEntries(); };
$('settleBtn').onclick = () => openSettle(selectedEntries.size > 0);   // ticked entries, or everything
$('selectEditBtn').onclick = () => openBulkEdit();
$('selectClearBtn').onclick = () => { selectedEntries.clear(); renderEntries(); };

// "06 Oct · 10:15 pm" (year only when it isn't this year) for the compact phone list.
function shortWhen(local){
  const d = new Date(local);
  if(!local || isNaN(d)) return '';
  const opts = { day: '2-digit', month: 'short' };
  if(d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return `${d.toLocaleDateString('en-IN', opts)} · ${formatDateTime(local)[1]}`;
}

$('entryBody').addEventListener('click', (e) => {
  if(e.target.closest('[data-stop]')) return;
  const row = e.target.closest('tr[data-id]');
  if(row) openEntryView(row.dataset.id);
});

/* --- entry details popup: Delete · Cancel · Edit --- */
let viewingEntryId = null;

function openEntryView(id){
  const s = cur();
  const en = s.entries.find(x => x.id === id);
  if(!en) return;
  viewingEntryId = id;
  const c = escapeHtml(s.currency);
  const xfer = isTransfer(en);
  const signCls = xfer ? 'transfer' : (en.sign < 0 ? 'minus' : 'plus');
  const excluded = s.members.filter(m => !en.splitAmong.includes(m));
  const row = (label, html) => `<div class="ev-row"><span class="ev-label">${label}</span><span class="ev-value">${html}</span></div>`;
  // Everyone, or the full picture: who's in and who's left out.
  const names = list => list.map(escapeHtml).join(', ');
  const splitRow = xfer ? row('Sent to', toChip(en.splitAmong[0] || '—')) : !excluded.length
    ? row('Split with', `<span class="split-all">Everyone (${s.members.length})</span>`)
    : row(`Included (${en.splitAmong.length} of ${s.members.length})`, names(en.splitAmong)) +
      row(`Excluded (${excluded.length})`, `<span class="excl-names">${names(excluded)}</span>`);
  $('entryViewBody').innerHTML = `
    <div class="ev-top">
      ${personAvatar(en.paidBy)}
      <div class="ev-purpose">${escapeHtml(en.purpose)}</div>
      <div class="ev-amount amt ${signCls}">${amtText(en, c)}</div>
    </div>
    ${xfer ? row('Type', '💸 Sent money') : en.category ? row('Category', `${catIcon(en.category)} ${escapeHtml(normCat(en.category))}`) : ''}
    ${row(xfer ? 'Sent by' : en.sign < 0 ? 'Paid by' : 'Received by', escapeHtml(en.paidBy))}
    ${en.payVia ? row('Via', escapeHtml(en.payVia)) : ''}
    ${row('When', escapeHtml(shortWhen(en.datetime) || '—'))}
    ${splitRow}
    ${en.note ? row('Note', escapeHtml(en.note)) : ''}`;
  openSheet('entryViewSheet');
}
$('evEditBtn').onclick = () => { closeSheet('entryViewSheet'); openEntrySheet(viewingEntryId); };
$('evDeleteBtn').onclick = () => deleteEntry(viewingEntryId);

async function deleteEntry(id){
  const s = cur();
  const en = s.entries.find(x => x.id === id);
  if(!en || !confirm(`Delete "${en.purpose}"?`)) return;
  if(!localMode()){
    s.entries = s.entries.filter(x => x.id !== id);
  } else {
    en.deleted = true;            // tombstone so the deletion syncs via share links
    touch(en); touch(s);
  }
  closeSheet('entrySheet');
  closeSheet('entryViewSheet');
  renderSplitDetail(s.id, true);
  if(await push({ type: 'deleteEntry', splitId: s.id, entryId: id })) toast('Entry deleted');
}

/* ---------------- ENTRY SHEET ---------------- */
let editingEntryId = null;
let entrySign = -1;

$('addEntryBtn').onclick = () => openEntrySheet(null);

function openEntrySheet(entryId){
  const s = cur();
  editingEntryId = entryId;
  const en = entryId ? s.entries.find(x => x.id === entryId) : null;

  $('entryFormTitle').textContent = en ? 'Edit entry' : 'Add entry';
  $('eSubmitBtn').textContent = en ? 'Save changes' : 'Add entry';
  $('eDeleteBtn').style.display = en ? '' : 'none';

  [$('eDay').value, $('eTime').value] = (en ? en.datetime : nowLocal()).split('T');
  const exact = !!en && !isSlotTime($('eTime').value);
  if (!en) $('eTime').value = slotOf($('eTime').value).time;   // new entries start on the current slot
  showExact(exact);
  $('eCur').textContent = s.currency;
  markSlot();
  $('eAmount').value = en ? en.amount : '';
  setSign(en ? en.sign : -1);
  $('ePurpose').value = en && !isTransfer(en) ? en.purpose : '';
  $('eNote').value = en ? (en.note || '') : '';
  fillCategory(en && !isTransfer(en) ? normCat(en.category) : '');

  // Paid by defaults to the logged-in user (who may be new to a shared split)
  fillPaidBy(en ? en.paidBy : me());
  extraTo = [];
  fillTo(en && isTransfer(en) ? en.splitAmong[0] : '');
  setEntryMode(en && isTransfer(en) ? 'transfer' : 'expense');
  dropOldDefaultPayMode(s);
  fillPayVia(en ? en.payVia : (lastPayVia(s) || s.payModes[0]));
  renderSplitPills(en ? en.splitAmong : s.members.concat(hasName(s.members, me()) ? [] : [me()]));
  $('purposeList').innerHTML = dedupe(liveEntries(s).map(x => x.purpose)).map(p => `<option value="${escapeHtml(p)}">`).join('');

  $('eAddedBy').innerHTML = en
    ? `Added by <strong>${escapeHtml(en.addedBy || '—')}</strong> · ${formatStamp(en.createdAt)}` +
      (en.updatedBy && en.updatedAt !== en.createdAt ? ` &nbsp;·&nbsp; last edited by <strong>${escapeHtml(en.updatedBy)}</strong> · ${formatStamp(en.updatedAt)}` : '')
    : '';
  $('eAddedBy').hidden = !en;   // only shown when editing an existing entry

  openSheet('entrySheet');
  if(!en) setTimeout(() => $('eAmount').focus(), 60);
}

function setSign(sign){
  entrySign = sign;
  const btn = $('eSign');
  const minus = sign < 0;
  btn.textContent = minus ? '−' : '+';
  btn.className = 'sign-toggle ' + (minus ? 'minus' : 'plus');
  $('eAmount').parentElement.className = 'amount-field ' + (minus ? 'minus' : 'plus');
}
$('eSign').onclick = () => setSign(-entrySign);

/* --- time of day: 4 slots + 🕐 for an exact time --- */
let exactOpen = false;
function showExact(on) {
  exactOpen = on;
  $('eExactWrap').style.display = on ? '' : 'none';
  $('eExactBtn').classList.toggle('on', on);
  $('eExactBtn').setAttribute('aria-pressed', on);
}
function markSlot() {
  const slot = slotOf($('eTime').value);
  document.querySelectorAll('#eSlots [data-slot]').forEach(b => b.classList.toggle('on', !!slot && b.dataset.slot === slot.time));
}
$('eSlots').addEventListener('click', e => {
  const b = e.target.closest('[data-slot]');
  if (b) { $('eTime').value = b.dataset.slot; showExact(false); markSlot(); }
});
$('eExactBtn').onclick = () => {
  if (exactOpen) { $('eTime').value = (slotOf($('eTime').value) || SLOTS[0]).time; showExact(false); }   // back to the slot
  else { showExact(true); $('eTime').focus(); }
  markSlot();
};
$('eTime').addEventListener('input', markSlot);

/* --- Expense vs Sent money --- */
let entryMode = 'expense';
function setEntryMode(mode){
  entryMode = mode;
  const xfer = mode === 'transfer';
  document.querySelectorAll('#eMode [data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  // style.display (not [hidden]): some of these have their own display rules.
  const show = (id, on) => { $(id).style.display = on ? '' : 'none'; };
  show('eWhatWrap', !xfer); show('eSplitWrap', !xfer);
  show('eToWrap', xfer); show('eSign', !xfer); show('eSignHint', !xfer);
  $('ePurpose').required = !xfer;
  $('ePaidByLabel').textContent = xfer ? 'Sent by' : 'Paid by';
  if(xfer) setSign(-1);
}
$('eMode').addEventListener('click', e => {
  const b = e.target.closest('[data-mode]');
  if(b){ setEntryMode(b.dataset.mode); if(b.dataset.mode === 'transfer') fillTo($('eTo').value); }
});

/* --- category chips: tap to pick, tap again to clear --- */
function fillCategory(selected){
  fillChips('eCategory', CATEGORIES.map(c => c.id), selected || '', id => `<span class="cat-emoji">${catIcon(id)}</span>${escapeHtml(id)}`);
}
$('eCategoryChips').addEventListener('click', e => {
  const chip = e.target.closest('.ef-chip');
  if(!chip) return;
  const old = $('eCategory').value, next = chip.dataset.value === old ? '' : chip.dataset.value;
  fillCategory(next);
  // Fill in "Purpose" from the category unless the user typed their own.
  const p = $('ePurpose').value.trim();
  if(!p || p === old) $('ePurpose').value = next;
});

/* --- "Sent to" chips (everyone except the sender) --- */
let extraTo = [];   // names typed in this sheet who aren't in the split yet (added on save)
function fillTo(selected){
  const s = cur(), from = $('ePaidBy').value;
  const names = s.members.slice();
  if(!hasName(names, me())) names.push(me());
  extraTo.concat(selected ? [selected] : []).forEach(n => { if(!hasName(names, n)) names.push(n); });
  const list = names.filter(n => n !== from);
  fillChips('eTo', list, list.includes(selected) ? selected : '', n => `${personAvatar(n)}<span>${escapeHtml(n === me() ? `${n} (you)` : n)}</span>`);
}
$('eToChips').addEventListener('click', e => {
  const chip = e.target.closest('.ef-chip');
  if(chip) fillTo(chip.dataset.value);
});

function fillPaidBy(selected){
  const s = cur();
  const names = s.members.slice();
  if(!hasName(names, me())) names.push(me());
  if(selected && !names.includes(selected)) names.push(selected);
  fillChips('ePaidBy', names, selected || names[0], n => `${personAvatar(n)}<span>${escapeHtml(n === me() ? `${n} (you)` : n)}</span>`);
}

// "Bank transfer" used to be a default method; drop it from older splits unless an entry actually used it.
function dropOldDefaultPayMode(s){
  const i = s.payModes.findIndex(m => m.toLowerCase() === 'bank transfer');
  if(i < 0 || liveEntries(s).some(e => (e.payVia || '').toLowerCase() === 'bank transfer')) return;
  s.payModes.splice(i, 1);
  touch(s);
  push({ type: 'saveSplitMeta', splitId: s.id });
}

function fillPayVia(selected){
  const s = cur();
  const modes = s.payModes.slice();
  if(selected && !modes.includes(selected)) modes.push(selected);
  fillChips('ePayVia', modes, selected || '', m => escapeHtml(m));
  $('ePayViaChips').insertAdjacentHTML('beforeend',
    '<button type="button" class="ef-chip ef-chip-add" data-manage aria-label="Add or edit payment methods">＋ Add</button>');
}

// Single-choice chips backed by a hidden input (#id holds the value, #idChips the chips).
function fillChips(id, values, selected, labelFn){
  $(id).value = values.includes(selected) ? selected : '';
  $(id + 'Chips').innerHTML = values.map(v =>
    `<button type="button" class="ef-chip${v === $(id).value ? ' on' : ''}" data-value="${escapeHtml(v)}" aria-pressed="${v === $(id).value}">${labelFn(v)}</button>`
  ).join('');
}

$('ePaidByChips').addEventListener('click', e => {
  const chip = e.target.closest('.ef-chip');
  if(!chip) return;
  fillPaidBy(chip.dataset.value);
  fillTo($('eTo').value);   // the sender can't also be the receiver
});
// Pay via is optional: tapping the chosen method again clears it.
$('ePayViaChips').addEventListener('click', e => {
  const chip = e.target.closest('.ef-chip');
  if(!chip) return;
  if(chip.hasAttribute('data-manage')){ openPayModes(); return; }
  fillPayVia(chip.dataset.value === $('ePayVia').value ? '' : chip.dataset.value);
});

/* --- Payment methods popup: add / rename / remove --- */
function openPayModes(){
  renderPayModes();
  $('pmNew').value = '';
  openSheet('payModesSheet');
}

function renderPayModes(){
  const s = cur();
  $('pmList').innerHTML = s.payModes.length
    ? s.payModes.map((m, i) => `<div class="pm-row">
        <input type="text" value="${escapeHtml(m)}" data-pm="${i}" maxlength="40" aria-label="Rename ${escapeHtml(m)}">
        <button type="button" class="pm-del" data-pm-del="${i}" aria-label="Remove ${escapeHtml(m)}" title="Remove">🗑</button>
      </div>`).join('')
    : '<div class="hint" style="margin:0 0 4px;">No payment methods yet.</div>';
}

function savePayModes(s, selected){
  touch(s);
  push({ type: 'saveSplitMeta', splitId: s.id });
  renderPayModes();
  fillPayVia(selected);
}

$('pmAddForm').addEventListener('submit', e => {
  e.preventDefault();
  const mode = cleanName($('pmNew').value);
  if(!mode) return;
  const s = cur();
  const existing = s.payModes.find(m => m.toLowerCase() === mode.toLowerCase());
  if(existing){ toast(`${existing} is already there`); return; }
  s.payModes.push(mode);
  $('pmNew').value = '';
  savePayModes(s, mode);   // pick the new one for this entry
});

$('pmList').addEventListener('change', e => {
  const input = e.target.closest('[data-pm]');
  if(!input) return;
  const s = cur();
  const i = +input.dataset.pm;
  const old = s.payModes[i];
  const name = cleanName(input.value);
  if(!name){ input.value = old; return; }
  if(name === old) return;
  if(s.payModes.some((m, j) => j !== i && m.toLowerCase() === name.toLowerCase())){
    toast(`${name} is already there`); input.value = old; return;
  }
  s.payModes[i] = name;
  savePayModes(s, $('ePayVia').value === old ? name : $('ePayVia').value);
});
$('pmList').addEventListener('keydown', e => {
  if(e.key === 'Enter' && e.target.matches('[data-pm]')){ e.preventDefault(); e.target.blur(); }
});

$('pmList').addEventListener('click', e => {
  const btn = e.target.closest('[data-pm-del]');
  if(!btn) return;
  const s = cur();
  const [removed] = s.payModes.splice(+btn.dataset.pmDel, 1);
  savePayModes(s, $('ePayVia').value === removed ? '' : $('ePayVia').value);
});

function renderSplitPills(selected){
  const s = cur();
  const names = s.members.slice();
  selected.forEach(n => { if(!names.includes(n)) names.push(n); });
  $('eSplitBox').innerHTML = names.map(n => {
    const on = selected.includes(n);
    return `<label class="split-pill ${on ? 'active' : ''}">
      <input type="checkbox" data-name="${escapeHtml(n)}" ${on ? 'checked' : ''}>${escapeHtml(n)}</label>`;
  }).join('');
  updateSplitCount();
}
$('eSplitBox').addEventListener('change', (e) => {
  if(e.target.matches('input[type=checkbox]')){
    e.target.parentElement.classList.toggle('active', e.target.checked);
    updateSplitCount();
  }
});
function getCheckedSplit(){
  return Array.from(document.querySelectorAll('#eSplitBox input:checked')).map(i => i.dataset.name);
}
function updateSplitCount(){
  const total = document.querySelectorAll('#eSplitBox input').length;
  const on = getCheckedSplit().length;
  $('eSplitCount').textContent = `(${on} of ${total})`;
}
function setAllPills(on){
  document.querySelectorAll('#eSplitBox input').forEach(i => { i.checked = on; i.parentElement.classList.toggle('active', on); });
  updateSplitCount();
}
$('eSplitAll').onclick = () => setAllPills(true);

$('eDeleteBtn').onclick = () => deleteEntry(editingEntryId);

$('entryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const s = cur();
  const amount = parseFloat($('eAmount').value);
  const xfer = entryMode === 'transfer';
  const paidBy = $('ePaidBy').value;
  const payVia = $('ePayVia').value;
  const to = $('eTo').value;
  const purpose = xfer ? `Sent to ${to}` : $('ePurpose').value.trim();
  const splitAmong = xfer ? [to] : getCheckedSplit();
  const category = xfer ? TRANSFER : $('eCategory').value;

  if(!(amount > 0)){ toast('Enter an amount greater than 0'); $('eAmount').focus(); return; }
  if(!paidBy){ toast(xfer ? 'Choose who sent the money' : 'Choose who paid'); return; }
  if(xfer && !to){ toast('Choose who it was sent to'); return; }
  if(xfer && to === paidBy){ toast('Sender and receiver must be different'); return; }
  if(!purpose){ toast('What was it for?'); $('ePurpose').focus(); return; }
  if(splitAmong.length === 0){ toast('Pick at least one person to share this with'); return; }

  // Anyone involved becomes a group member
  const btn = $('eSubmitBtn');
  btn.disabled = true;
  try{
    if(!await ensurePeople(s, [paidBy, ...splitAmong])) return;
    await saveEntryFromForm(s, { paidBy, payVia, purpose, amount, splitAmong, category });
  } finally {
    btn.disabled = false;
  }
});

async function saveEntryFromForm(s, { paidBy, payVia, purpose, amount, splitAmong, category }){
  const data = {
    datetime: $('eDay').value ? `${$('eDay').value}T${($('eTime').value || '00:00').slice(0, 5)}` : nowLocal(),
    amount: round2(amount),
    sign: entryMode === 'transfer' ? -1 : entrySign,
    purpose, payVia, paidBy, category: category || '',
    location: '',   // entries don't keep a location (the split has one)
    geo: null,
    note: $('eNote').value.trim(),
    splitAmong
  };

  let en = editingEntryId && s.entries.find(x => x.id === editingEntryId);
  if(en){
    Object.assign(en, data);
    touch(en);
  } else {
    const now = Date.now();
    en = { id: newId('e'), ...data, addedBy: me(), createdAt: now, updatedAt: now, updatedBy: me() };
    s.entries.push(en);
  }
  touch(s);
  const isEdit = !!editingEntryId;
  closeSheet('entrySheet');
  renderSplitDetail(s.id, true);
  if(await push({ type: 'saveEntry', splitId: s.id, entryId: en.id })) toast(isEdit ? 'Entry updated' : 'Entry added');
}

function lastEntry(s){ return sortedEntries(s).slice(-1)[0]; }
function lastPayVia(s){ const l = lastEntry(s); return l && l.payVia; }

/* ---------------- EDIT SEVERAL ENTRIES AT ONCE ---------------- */
let bulkSlot = '';
function bulkPicked(){
  const s = cur();
  return s ? visibleEntries.filter(e => selectedEntries.has(e.id)) : [];
}
const bulkLabel = n => `${personAvatar(n)}<span>${escapeHtml(n === me() ? `${n} (you)` : n)}</span>`;
function markBulkSlot(){
  document.querySelectorAll('#bSlots [data-slot]').forEach(b => b.classList.toggle('on', b.dataset.slot === bulkSlot));
}
function openBulkEdit(){
  const s = cur(), picked = bulkPicked();
  if(!picked.length) return;
  const n = picked.length;
  $('bulkTitle').textContent = `Edit ${n} entr${n === 1 ? 'y' : 'ies'}`;
  $('bulkApply').textContent = `Apply to ${n}`;
  fillChips('bCategory', CATEGORIES.map(c => c.id), '', id => `<span class="cat-emoji">${catIcon(id)}</span>${escapeHtml(id)}`);
  fillChips('bPayVia', s.payModes, '', m => escapeHtml(m));
  fillChips('bPaidBy', s.members, '', bulkLabel);
  bulkSlot = ''; markBulkSlot();
  $('bDay').value = '';
  $('bSplitOn').checked = false;
  $('bSplitBox').style.display = 'none';
  $('bSplitBox').innerHTML = s.members.map(m => `<label class="split-pill active"><input type="checkbox" data-name="${escapeHtml(m)}" checked>${escapeHtml(m)}</label>`).join('');
  // Sent-money entries keep their category and receiver; only the rest can change those.
  const onlyTransfers = picked.every(isTransfer);
  $('bCatWrap').style.display = $('bSplitWrap').style.display = onlyTransfers ? 'none' : '';
  openSheet('bulkSheet');
}
// tap a chip to choose it, tap again to leave that field unchanged
[['bCategory', () => CATEGORIES.map(c => c.id), id => `<span class="cat-emoji">${catIcon(id)}</span>${escapeHtml(id)}`],
 ['bPayVia', () => cur().payModes, m => escapeHtml(m)],
 ['bPaidBy', () => cur().members, bulkLabel]].forEach(([id, values, label]) => {
  $(id + 'Chips').addEventListener('click', e => {
    const chip = e.target.closest('.ef-chip');
    if(chip) fillChips(id, values(), chip.dataset.value === $(id).value ? '' : chip.dataset.value, label);
  });
});
$('bSlots').addEventListener('click', e => {
  const b = e.target.closest('[data-slot]');
  if(b){ bulkSlot = bulkSlot === b.dataset.slot ? '' : b.dataset.slot; markBulkSlot(); }
});
$('bSplitOn').addEventListener('change', () => { $('bSplitBox').style.display = $('bSplitOn').checked ? '' : 'none'; });
$('bSplitBox').addEventListener('change', e => {
  if(e.target.matches('input[type=checkbox]')) e.target.parentElement.classList.toggle('active', e.target.checked);
});

$('bulkForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const s = cur(), picked = bulkPicked();
  const category = $('bCategory').value, payVia = $('bPayVia').value, paidBy = $('bPaidBy').value, day = $('bDay').value;
  const split = $('bSplitOn').checked ? Array.from(document.querySelectorAll('#bSplitBox input:checked')).map(i => i.dataset.name) : null;
  if(split && !split.length){ toast('Pick at least one person to share with'); return; }
  if(!category && !payVia && !paidBy && !bulkSlot && !day && !split){ toast('Nothing to change yet'); return; }

  let changed = 0, skipped = 0;
  const done = [];
  for(const en of picked){
    const xfer = isTransfer(en);
    if(paidBy && xfer && en.splitAmong[0] === paidBy){ skipped++; continue; }   // sender can't be the receiver
    if(category && !xfer) en.category = category;
    if(payVia) en.payVia = payVia;
    if(paidBy) en.paidBy = paidBy;
    if(split && !xfer) en.splitAmong = split.slice();
    if(bulkSlot || day){
      const [d, t] = String(en.datetime || '').split('T');
      en.datetime = `${day || d || nowLocal().slice(0, 10)}T${bulkSlot || (t || '00:00').slice(0, 5)}`;
    }
    touch(en);
    done.push(en);
    changed++;
  }
  if(!changed){ toast('Nothing was changed'); return; }
  touch(s);
  closeSheet('bulkSheet');
  selectedEntries.clear();
  renderSplitDetail(s.id, true);
  let ok = true;
  for(const en of done){
    if(!await push({ type: 'saveEntry', splitId: s.id, entryId: en.id })) ok = false;
  }
  if(ok) toast(`Updated ${changed} entr${changed === 1 ? 'y' : 'ies'}${skipped ? ` (${skipped} skipped)` : ''}`);
});

/* ---------------- SETTLEMENT ---------------- */
function computeBalances(s, only){
  const entries = only || liveEntries(s);
  const people = dedupe(s.members.concat(...entries.map(e => [e.paidBy, ...e.splitAmong])));
  const paid = {}, share = {}, sent = {}, got = {};
  people.forEach(p => { paid[p] = 0; share[p] = 0; sent[p] = 0; got[p] = 0; });

  // An expense (−): payer put money in, each sharer owes a slice.
  // A receipt (+): receiver holds group money, each sharer is owed a slice back.
  // Sent money: the sender already paid the receiver, so the sender owes less and the receiver is owed less.
  entries.forEach(e => {
    if(!e.splitAmong.length) return;
    if(isTransfer(e)){ sent[e.paidBy] += e.amount; got[e.splitAmong[0]] += e.amount; return; }
    const signed = -e.sign * e.amount;
    paid[e.paidBy] += signed;
    const per = signed / e.splitAmong.length;
    e.splitAmong.forEach(n => { share[n] += per; });
  });

  const balance = {};
  people.forEach(p => { balance[p] = round2(paid[p] - share[p] + sent[p] - got[p]); });

  const creditors = people.filter(p => balance[p] > 0.005).map(p => ({ name: p, amt: balance[p] })).sort((a, b) => b.amt - a.amt);
  const debtors = people.filter(p => balance[p] < -0.005).map(p => ({ name: p, amt: -balance[p] })).sort((a, b) => b.amt - a.amt);
  const transactions = [];
  let ci = 0, di = 0;
  while(ci < creditors.length && di < debtors.length){
    const c = creditors[ci], d = debtors[di];
    // Per-person rounding can leave a paisa of drift; settle what the debtor actually owes.
    const amt = Math.abs(c.amt - d.amt) <= 0.02 ? d.amt : Math.min(c.amt, d.amt);
    if(amt > 0.005) transactions.push({ from: d.name, to: c.name, amount: round2(amt) });
    c.amt = round2(c.amt - amt);
    d.amt = round2(d.amt - amt);
    if(c.amt <= 0.005) ci++;
    if(d.amt <= 0.005) di++;
  }
  return { people, paid, share, sent, got, balance, transactions };
}

function renderSettlement(){
  const s = cur();
  const c = escapeHtml(s.currency);
  const entries = settleScope ? liveEntries(s).filter(e => settleScope.has(e.id)) : liveEntries(s);
  $('settleTitle').textContent = settleScope ? `Settle up · ${entries.length} selected` : 'Settle up';
  $('exportBtn').textContent = settleScope ? '⬇ Export selected' : '⬇ Export';
  const spent = entries.filter(e => e.sign < 0 && !isTransfer(e)).reduce((t, e) => t + e.amount, 0);
  const recv = entries.filter(e => e.sign > 0).reduce((t, e) => t + e.amount, 0);
  const transfers = entries.filter(isTransfer);
  const calc = computeBalances(s, entries);
  const { share, balance, transactions } = calc;
  // Settling only some entries: leave out people who have nothing to do with them.
  const people = settleScope ? calc.people.filter(p => calc.paid[p] || share[p] || calc.sent[p] || calc.got[p]) : calc.people;

  // Spending by category (expenses only), biggest first.
  const byCat = {};
  entries.filter(e => e.sign < 0 && !isTransfer(e)).forEach(e => {
    const k = normCat(e.category) || 'Uncategorised';
    byCat[k] = (byCat[k] || 0) + e.amount;
  });
  const cats = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  $('catSection').hidden = !(cats.length && cats.some(([k]) => k !== 'Uncategorised'));
  $('catList').innerHTML = cats.map(([k, amt]) => `<div class="person-row cat-row">
      <div class="person-left"><span class="person-name"><span class="cat-emoji in-row">${catIcon(k) || '❔'}</span>${escapeHtml(k)}</span></div>
      <div class="person-bal"><b>${c}${formatNum(amt)}</b></div></div>`).join('');

  $('paidSection').hidden = !transfers.length;
  $('paidList').innerHTML = transfers.map(t => `<div class="settle-row">
      <strong>${escapeHtml(t.paidBy)}</strong><span class="arrow">→</span><strong>${escapeHtml(t.splitAmong[0] || '')}</strong>
      <span class="amt">${c}${formatNum(t.amount)}</span></div>`).join('');

  $('statGrid').innerHTML = `
    <div class="stat-box"><div class="stat-label">Total spent</div><div class="stat-value">${c}${formatNum(spent)}</div></div>
    ${recv ? `<div class="stat-box"><div class="stat-label">Received</div><div class="stat-value">${c}${formatNum(recv)}</div></div>` : ''}
    <div class="stat-box"><div class="stat-label">People</div><div class="stat-value">${people.length}</div></div>
    <div class="stat-box"><div class="stat-label">Entries</div><div class="stat-value">${entries.length}</div></div>`;

  $('shareList').innerHTML = people.length ? people.map(p => {
    const b = balance[p];
    const cls = b > 0.005 ? 'bal-pos' : (b < -0.005 ? 'bal-neg' : 'bal-zero');
    const label = b > 0.005 ? 'gets back' : (b < -0.005 ? 'owes' : '');
    // Name over "paid · share" on the left; label over amount on the right.
    return `<div class="person-row">
      <div class="person-left">
        <span class="person-name">${escapeHtml(p)}${user && p === me() ? ' <span class="you">YOU</span>' : ''}</span>
        <span class="person-sub">${personSummary(entries, p, c)} · share ${c}${formatNum(share[p])}</span>
      </div>
      <div class="person-bal ${cls}">${label
        ? `<small>${label}</small><b>${c}${formatNum(Math.abs(b))}</b>`
        : '<b>✓ settled</b>'}</div>
    </div>`;
  }).join('') : '<div class="settle-empty">Add people and entries to see balances.</div>';

  $('settleList').innerHTML = transactions.length
    ? transactions.map(t => `<div class="settle-row">
        <strong>${escapeHtml(t.from)}</strong><span class="arrow">→</span><strong>${escapeHtml(t.to)}</strong>
        <span class="amt">${c}${formatNum(t.amount)}</span></div>`).join('')
    : `<div class="settle-empty">${entries.length ? "Everyone's even. No payments needed 🎉" : 'Nothing to settle yet.'}</div>`;
}

function personSummary(entries, p, c){
  const out = entries.filter(e => e.paidBy === p && e.sign < 0 && !isTransfer(e)).reduce((t, e) => t + e.amount, 0);
  const got = entries.filter(e => e.paidBy === p && e.sign > 0).reduce((t, e) => t + e.amount, 0);
  const sent = entries.filter(e => isTransfer(e) && e.paidBy === p).reduce((t, e) => t + e.amount, 0);
  const back = entries.filter(e => isTransfer(e) && e.splitAmong[0] === p).reduce((t, e) => t + e.amount, 0);
  const parts = [`paid ${c}${formatNum(out)}`];
  if(got) parts.push(`received ${c}${formatNum(got)}`);
  if(sent) parts.push(`sent ${c}${formatNum(sent)}`);
  if(back) parts.push(`got ${c}${formatNum(back)}`);
  return parts.join(' · ');
}


$('editDetailsBtn').onclick = () => { location.hash = `#/edit/${encodeURIComponent(currentSplitId)}`; };

/* --- delete / leave (from the splits list) --- */
async function deleteSplitAsk(id){
  const s = getSplit(id);
  if(!s) return;
  const leaving = !localMode() && s.role !== 'owner';
  const ok = await confirmDialog({
    icon: leaving ? '🚪' : '🗑️',
    title: leaving ? 'Leave this split?' : 'Delete this split?',
    message: leaving
      ? `You'll lose access to <strong>${escapeHtml(s.name)}</strong> until someone shares it with you again.`
      : `<strong>${escapeHtml(s.name)}</strong>${(n => n ? ` and its ${n} entr${n === 1 ? 'y' : 'ies'}` : '')(liveEntries(s).length)} will be deleted${!localMode() && s.collaborators > 1 ? ' for <strong>everyone</strong> it’s shared with' : ''}. This can’t be undone.`,
    confirmLabel: leaving ? 'Leave split' : 'Delete split'
  });
  if(!ok) return;
  if(!localMode() && !await push({ type: leaving ? 'leaveSplit' : 'deleteSplit', splitId: s.id })) return;
  delete splits[s.id];
  setFavourite(s.id, false);
  persistSplits();
  toast(leaving ? 'You left the split' : 'Split deleted');
  rerender();
}

// Promise-based confirm popup: resolves true on confirm, false on cancel / close.
let confirmResolve = null;
function confirmDialog({ icon, title, message, confirmLabel }){
  if(confirmResolve) confirmResolve(false);
  $('confirmIcon').textContent = icon || '⚠️';
  $('confirmTitle').textContent = title;
  $('confirmMessage').innerHTML = message;
  $('confirmOkBtn').textContent = confirmLabel || 'Confirm';
  openSheet('confirmSheet');
  setTimeout(() => $('confirmCancelBtn').focus(), 50);
  return new Promise(resolve => { confirmResolve = resolve; });
}
function settleConfirm(result){
  const r = confirmResolve;
  confirmResolve = null;
  if(!$('confirmSheet').hidden) closeSheet('confirmSheet');
  if(r) r(result);
}
$('confirmOkBtn').onclick = () => settleConfirm(true);
$('confirmCancelBtn').onclick = () => settleConfirm(false);

/* ---------------- SHARE / IMPORT ---------------- */
// No server: the whole split travels inside the link. Whoever opens it gets a
// copy; when they share back, entries are merged by id (newest edit wins).
$('shareBtn').onclick = () => shareSplit(cur());

async function shareSplit(s){
  if(CLOUD && !user){ toast('Log in to share — this split comes with you'); openLogin(); return; }
  if(CLOUD){
    if(!s.shareCode){ toast('Connect to the internet to share this split'); return; }
    openShareSheet(s);
    return;
  }
  const url = `${location.origin}${location.pathname}#/import/${await encodeSplit(s)}`;
  const text = `Join "${s.name}" on SplitEasy — add your expenses and share the link back so I can merge them:`;
  if(navigator.share){
    try{ await navigator.share({ title: `SplitEasy · ${s.name}`, text, url }); return; }
    catch(err){ if(err.name === 'AbortError') return; }
  }
  try{
    await navigator.clipboard.writeText(url);
    toast('Share link copied — send it to your group');
  } catch(_){
    prompt('Copy this link and send it to your group:', url);
  }
}

async function renderImport(payload){
  const box = $('importBody');
  showView('import');
  let incoming;
  try{ incoming = await decodeSplit(payload); }
  catch(_){ incoming = null; }
  if(!incoming || !incoming.id || !Array.isArray(incoming.entries)){
    box.innerHTML = `<div class="step-title">That link looks broken</div>
      <p class="hint">Ask whoever shared it to send the link again.</p>
      <a href="#/" class="btn-primary btn-link" style="padding:11px 20px;">Go home</a>`;
    return;
  }
  const existing = CLOUD ? null : getSplit(incoming.id);
  const n = incoming.entries.filter(e => !e.deleted).length;
  box.innerHTML = `
    <div class="split-hero-type" style="color:var(--sage)">Shared split</div>
    <div class="step-title" style="font-size:28px;">${escapeHtml(incoming.name)}</div>
    <p class="hint" style="font-size:13.5px;">
      From ${escapeHtml(incoming.updatedBy || incoming.createdBy || 'someone')} · ${incoming.members.length} people · ${n} entr${n === 1 ? 'y' : 'ies'}
      ${incoming.location ? ` · 📍 ${escapeHtml(incoming.location)}` : ''}
    </p>
    <p class="hint">${existing
      ? 'You already have this split. Merging keeps every entry from both copies; where the same entry was edited, the newest edit wins.'
      : 'Save it to your splits, add your own expenses, then tap Share to send your updates back to the group.'}</p>
    <div class="form-actions">
      <button class="btn-primary" id="importBtn">${existing ? 'Merge updates' : 'Save to my splits'}</button>
      <a href="#/" class="btn-ghost btn-link" style="padding:11px 20px;">Cancel</a>
    </div>`;
  if(CLOUD){
    $('importBtn').textContent = 'Save to my account';
    $('importBtn').onclick = () => requireLogin(async () => {
      try{
        const saved = await Cloud.uploadSplit(incoming);
        splits[saved.id] = saved;
        toast('Split saved to your account');
        history.replaceState(null, '', `#/split/${encodeURIComponent(saved.id)}`);
        route();
      } catch(err){ toast(err.message); }
    });
    return;
  }
  $('importBtn').onclick = () => {
    const merged = existing ? mergeSplits(existing, incoming) : incoming;
    splits[merged.id] = merged;
    persistSplits();
    toast(existing ? 'Updates merged' : 'Split saved');
    history.replaceState(null, '', `#/split/${encodeURIComponent(merged.id)}`);
    route();
  };
}

function mergeSplits(local, remote){
  const newer = (remote.updatedAt || 0) > (local.updatedAt || 0) ? remote : local;
  const byId = {};
  local.entries.concat(remote.entries).forEach(e => {
    if(!byId[e.id] || (e.updatedAt || 0) > (byId[e.id].updatedAt || 0)) byId[e.id] = e;
  });
  const entries = Object.values(byId);
  return {
    ...newer,
    members: dedupe(local.members.concat(remote.members)),
    payModes: dedupe((local.payModes || []).concat(remote.payModes || [])),
    entries,
    updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0)
  };
}

async function encodeSplit(split){
  const bytes = new TextEncoder().encode(JSON.stringify(split));
  if(window.CompressionStream){
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    return 'z' + toB64Url(new Uint8Array(await new Response(stream).arrayBuffer()));
  }
  return 'b' + toB64Url(bytes);
}
async function decodeSplit(payload){
  const kind = payload[0];
  let bytes = fromB64Url(payload.slice(1));
  if(kind === 'z'){
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  } else if(kind !== 'b') throw new Error('bad payload');
  return JSON.parse(new TextDecoder().decode(bytes));
}
function toB64Url(bytes){
  let bin = '';
  for(let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64Url(str){
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, ch => ch.charCodeAt(0));
}

/* ---------------- GEOLOCATION ---------------- */
function captureGeo(btn, input, infoId, onGeo){
  if(!navigator.geolocation){ toast('Location is not available on this device'); return; }
  const orig = btn.textContent;
  btn.textContent = '…'; btn.disabled = true;
  navigator.geolocation.getCurrentPosition(async pos => {
    const geo = { lat: round6(pos.coords.latitude), lng: round6(pos.coords.longitude) };
    onGeo(geo);
    renderGeoInfo(infoId, geo);
    if(!input.value.trim()){
      input.value = `${geo.lat.toFixed(4)}, ${geo.lng.toFixed(4)}`;
      const place = await reverseGeocode(geo);
      if(place) input.value = place;
    }
    btn.textContent = orig; btn.disabled = false;
  }, err => {
    btn.textContent = orig; btn.disabled = false;
    toast(err.code === 1 ? 'Location permission denied' : 'Could not get your location');
  }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
}

async function reverseGeocode({ lat, lng }){
  try{
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=14&lat=${lat}&lon=${lng}`,
      { headers: { 'Accept-Language': navigator.language || 'en' } });
    if(!res.ok) return null;
    const j = await res.json();
    const a = j.address || {};
    const parts = [a.suburb || a.neighbourhood || a.village || a.town, a.city || a.county || a.state_district, a.state];
    return dedupe(parts.filter(Boolean)).slice(0, 2).join(', ') || j.display_name || null;
  } catch(_){ return null; }
}

function renderGeoInfo(id, geo){
  $(id).innerHTML = geo
    ? `📍 Pinned at ${geo.lat.toFixed(4)}, ${geo.lng.toFixed(4)} · <a href="${mapUrl(geo)}" target="_blank" rel="noopener">view map</a> · <a href="#" data-clear-geo="${id}">remove pin</a>`
    : '';
}
document.addEventListener('click', e => {
  const a = e.target.closest('[data-clear-geo]');
  if(!a) return;
  e.preventDefault();
  draftGeo = null;
  renderGeoInfo(a.dataset.clearGeo, null);
});

function mapUrl(geo){ return `https://www.google.com/maps?q=${geo.lat},${geo.lng}`; }

/* ---------------- UTILS ---------------- */
function $(id){ return document.getElementById(id); }
function uid(prefix){ return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function round2(n){ return Math.round(n * 100) / 100; }
function round6(n){ return Math.round(n * 1e6) / 1e6; }
function formatNum(n){ return round2(n).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 }); }
function cleanName(s){ return String(s || '').replace(/\s+/g, ' ').trim().slice(0, 40); }
function hasName(list, name){ return list.some(m => m.toLowerCase() === String(name).toLowerCase()); }
function dedupe(arr){ return Array.from(new Set(arr)); }
function initials(name){ return name.split(' ').filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join(''); }
function slug(s){ return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'split'; }
function escapeHtml(str){ return String(str ?? '').replace(/[&<>"']/g, m => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[m])); }

function nowLocal(){
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
function formatDateTime(local){
  if(!local) return ['—', ''];
  const d = new Date(local);
  if(isNaN(d)) return [escapeHtml(local), ''];
  return [
    d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
    isSlotTime(local.slice(11)) ? slotOf(local.slice(11)).name : d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })
  ];
}
// "Today", "Yesterday", or "Thu, 3 Dec 2026" for a YYYY-MM-DD key.
function dayLabel(key){
  if(!key) return 'No date';
  const d = new Date(key + 'T00:00:00');
  if(isNaN(d)) return key;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = Math.round((today - d) / 86400000);
  const full = d.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  return diff === 0 ? `Today · ${full}` : diff === 1 ? `Yesterday · ${full}` : full;
}
function formatDay(ts){ return ts ? new Date(ts).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : ''; }
function formatStamp(ts){ return ts ? new Date(ts).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : ''; }

/* ---------------- CLOUD: SHARE SHEET ---------------- */
function joinUrl(s){ return `${location.origin}${location.pathname}#/join/${s.shareCode}`; }

let sharingSplit = null;   // the split the share sheet is open for (may not be the open one)
async function openShareSheet(s){
  sharingSplit = s;
  $('shareLink').value = joinUrl(s);
  $('shareLinkBtn').textContent = navigator.share ? 'Share' : 'Copy';
  $('shareLinkHint').innerHTML = `Anyone with this link can join after signing in.` +
    (s.role === 'owner' ? ` <button type="button" class="btn-link-text" id="resetLinkBtn">Reset link</button>` : '');
  if($('resetLinkBtn')) $('resetLinkBtn').onclick = async () => {
    if(!confirm('Make a new invite link? The old link stops working (people who already joined keep access).')) return;
    try{ s.shareCode = await Cloud.resetShareCode(s); $('shareLink').value = joinUrl(s); toast('New link ready'); }
    catch(err){ toast(err.message); }
  };
  openSheet('shareSheet');
  renderCollaborators(s);
}

async function renderCollaborators(s){
  const box = $('collabList');
  let data;
  try{ data = await Cloud.collaborators(s); }
  catch(err){ box.innerHTML = `<div class="hint">${escapeHtml(err.message)}</div>`; return; }
  s.collaborators = data.members.length;
  const isOwner = s.role === 'owner';
  box.innerHTML = data.members.map(m => `
    <div class="collab-row">
      <span class="user-avatar">${escapeHtml(initials(m.name || m.email || '?'))}</span>
      <span class="who">${escapeHtml(m.name || m.email)}${m.userId === user.id ? ' (you)' : ''}<small>${escapeHtml(m.email || '')}</small></span>
      <span class="role">${m.role}</span>
      ${isOwner && m.userId !== user.id ? `<button class="btn-icon" data-remove-user="${m.userId}" title="Remove access">✕</button>` : ''}
    </div>`).join('') + data.invites.map(email => `
    <div class="collab-row">
      <span class="user-avatar" style="background:var(--paper-dim)">✉</span>
      <span class="who">${escapeHtml(email)}<small>Invited — joins when they sign up</small></span>
      <button class="btn-icon" data-cancel-invite="${escapeHtml(email)}" title="Cancel invite">✕</button>
    </div>`).join('');
}

$('collabList').addEventListener('click', async e => {
  const s = sharingSplit;
  const rm = e.target.closest('[data-remove-user]');
  const ci = e.target.closest('[data-cancel-invite]');
  try{
    if(rm){
      if(!confirm('Remove this person’s access to the split?')) return;
      await Cloud.removeCollaborator(s, rm.dataset.removeUser);
    } else if(ci){
      await Cloud.cancelInvite(s, ci.dataset.cancelInvite);
    } else return;
    renderCollaborators(s);
  } catch(err){ toast(err.message); }
});

$('inviteForm').addEventListener('submit', async e => {
  e.preventDefault();
  const s = sharingSplit;
  const email = $('inviteEmail').value.trim();
  try{
    const result = await Cloud.invite(s, email);
    $('inviteEmail').value = '';
    toast(result === 'added' ? `${email} now has access` : `Invite saved — send them the link so they can sign up`);
    renderCollaborators(s);
  } catch(err){ toast(err.message); }
});

$('shareLinkBtn').onclick = async () => {
  const s = sharingSplit;
  const url = joinUrl(s);
  if(navigator.share){
    try{ await navigator.share({ title: `SplitEasy · ${s.name}`, text: `Join "${s.name}" on SplitEasy and add your expenses:`, url }); return; }
    catch(err){ if(err.name === 'AbortError') return; }
  }
  try{ await navigator.clipboard.writeText(url); toast('Invite link copied'); }
  catch(_){ $('shareLink').select(); document.execCommand('copy'); toast('Invite link copied'); }
};

/* ---------------- CLOUD: JOIN LINK ---------------- */
function renderJoin(code){
  const box = $('importBody');
  showView('import');
  if(!CLOUD){
    box.innerHTML = `<div class="step-title">Online sharing isn't set up</div>
      <p class="hint">This copy of SplitEasy isn't connected to a database, so invite links don't work here.</p>
      <a href="#/" class="btn-primary btn-link" style="padding:11px 20px;">Go home</a>`;
    return;
  }
  box.innerHTML = `<div class="split-hero-type" style="color:var(--sage)">You're invited</div>
    <div class="step-title" style="font-size:26px;">Join a shared split</div>
    <p class="hint" style="font-size:13.5px;">Sign in or create an account to see the split and add your expenses. Everyone sees changes live.</p>
    <div class="form-actions"><button class="btn-primary" id="joinBtn">${user ? 'Join split' : 'Sign in to join'}</button></div>`;
  const join = async () => {
    try{
      const id = await Cloud.joinByCode(code);
      const s = await Cloud.loadSplit(id);
      if(s) splits[id] = s;
      toast('You joined the split');
      history.replaceState(null, '', `#/split/${encodeURIComponent(id)}`);
      route();
    } catch(err){ toast(err.message); }
  };
  $('joinBtn').onclick = () => requireLogin(join);
  if(user && !cloudLoading) join();
}

/* ---------------- SYNC: DEVICE ⇄ ACCOUNT ---------------- */
const idRemap = {};   // guest split id -> id it got in your account

// Splits made before logging in move into your account automatically.
async function uploadGuestSplits(){
  const local = await Store.get(SPLITS_KEY, {});
  const list = Object.values(local);
  if(!list.length) return;
  let moved = 0;
  for(const ls of list){
    try{
      const saved = await Cloud.uploadSplit(adoptGuestSplit(ls, user.name));
      idRemap[ls.id] = saved.id;
      if(isFavourite(ls.id)){ setFavourite(ls.id, false); setFavourite(saved.id, true); }
      delete local[ls.id];
      moved++;
      await Store.set(SPLITS_KEY, local);
    } catch(err){
      if(isNetworkError(err)) throw err;
      toast(`Couldn’t save "${ls.name}" to your account: ${err.message}`);
      break;
    }
  }
  if(!Object.keys(local).length) await Store.del(SPLITS_KEY);
  if(moved) toast(`${moved} split${moved > 1 ? 's' : ''} from this device saved to your account`);
}

// Send queued changes, move guest splits up, then pull the latest of everything.
async function syncWithServer(firstLoad){
  if(!CLOUD || !user || syncing) return;
  syncing = true;
  renderStatusBar();
  try{
    await flushOutbox();
    if(firstLoad){
      try{
        const joined = await Cloud.acceptInvites();
        if(joined) toast(`You were added to ${joined} shared split${joined > 1 ? 's' : ''}`);
      } catch(err){ if(isNetworkError(err)) throw err; }
    }
    await uploadGuestSplits();
    splits = await Cloud.loadAll();
    persistSplits();
  } catch(err){
    if(!isNetworkError(err)) toast('Could not load your splits: ' + err.message);
    else if(!IS_PWA) toast('You’re offline — connect to the internet to load your splits');
  } finally {
    syncing = false;
    cloudLoading = false;
    renderStatusBar();
  }
}

/* --- header notice --- */
function renderStatusBar(){
  const bar = $('statusBar');
  let html = '', cls = 'statusbar';
  if(CLOUD && !user && authReady){
    html = `<span class="sb-long">💾 Saved on this device only — <strong>log in to save your data and sync</strong> it everywhere.</span>
      <span class="sb-short">💾 Saved on this device — <strong>log in to sync</strong></span>`;
  } else if(CLOUD && user && IS_PWA && (!navigator.onLine || outbox.length)){
    const n = outbox.length;
    const changes = `${n} change${n > 1 ? 's' : ''}`;
    cls += ' statusbar-offline';
    html = navigator.onLine
      ? `<span>🔄 Syncing ${changes}…</span>`
      : `<span>📴 Offline — showing your saved splits.${n ? ` ${changes} will sync when you’re back online.` : ''}</span>`;
  }
  bar.className = cls;
  bar.hidden = !html;
  bar.innerHTML = html;
}

/* ---------------- CLOUD: REALTIME ---------------- */
let liveStatus = '';

// Re-draw whatever is on screen after data changed underneath it.
function rerender(splitId){
  if(!localMode()) persistSplits();   // keep the offline copy current
  if(currentView === 'split'){
    if(!getSplit(currentSplitId)){
      if(idRemap[currentSplitId]){ location.replace(`#/split/${encodeURIComponent(idRemap[currentSplitId])}`); return; }
      toast('This split was deleted or you no longer have access'); location.hash = '#/splits'; return;
    }
    if(!splitId || splitId === currentSplitId) renderSplitDetail(currentSplitId, true);
  } else if(currentView === 'splits'){
    renderSplitList(true);
  } else if(currentView === 'home'){
    renderHome();
  }
}

function findEntrySplit(entryId){
  return Object.values(splits).find(s => s.entries.some(e => e.id === entryId));
}

const liveHandlers = {
  entryChanged(en){
    const s = getSplit(en.splitId);
    if(!s) return;
    const i = s.entries.findIndex(x => x.id === en.id);
    if(i >= 0) s.entries[i] = en; else s.entries.push(en);
    rerender(s.id);
  },
  entryDeleted(id){
    const s = findEntrySplit(id);
    if(!s) return;
    s.entries = s.entries.filter(x => x.id !== id);
    if(editingEntryId === id && !$('entrySheet').hidden){ closeSheet('entrySheet'); toast('Someone deleted this entry'); }
    rerender(s.id);
  },
  splitChanged(id, apply){
    const s = getSplit(id);
    if(s){ apply(s); rerender(id); }
    else refreshSplit(id);
  },
  splitDeleted(id){
    if(!getSplit(id)) return;
    delete splits[id];
    rerender(id);
  },
  accessChanged(type, row){
    if(!row || !row.split_id) return;
    if(type === 'DELETE' && row.user_id === user.id){ delete splits[row.split_id]; rerender(row.split_id); return; }
    refreshSplit(row.split_id);   // someone joined/left, or we were added
  },
  status(st){
    liveStatus = st;
  }
};

/* ---------------- INIT ---------------- */
let signedInAs = null;
let resumedOffline = false;

async function onSignedIn(session){
  if(signedInAs === session.user.id){
    // Back online after an offline start: the session is valid again.
    if(resumedOffline){ resumedOffline = false; Cloud.subscribe(liveHandlers); await syncWithServer(false); rerender(); }
    return;
  }
  signedInAs = session.user.id;
  authReady = true;
  cloudLoading = true;
  user = await Cloud.profileFor(session);
  splits = {};   // device-only splits are uploaded by syncWithServer, not shown as account data
  renderAuth();
  if(IS_PWA){
    // Installed app: show the offline copy straight away, then refresh it.
    Store.set('last_user', user).catch(() => {});
    outbox = await Store.get(outboxKey(), []);
    const cached = await Store.get(cacheKey(), null);
    if(cached){ splits = cached; cloudLoading = false; route(); }
  }
  renderStatusBar();
  await syncWithServer(true);
  Cloud.subscribe(liveHandlers);
  const back = takeReturn();
  if(!$('loginSheet').hidden) finishLogin();
  else if(back && back !== location.hash && (!location.hash || location.hash === '#/')) location.hash = back;
  else route();
}

// Installed app opened offline after the login token expired: Supabase can't
// refresh it, so it reports no session. Carry on with the offline copy; the
// session refreshes by itself once we're back online and catchUp() syncs.
async function resumeOffline(){
  if(!IS_PWA || navigator.onLine) return false;
  const last = await Store.get('last_user', null);
  const hasSession = Object.keys(localStorage).some(k => /^sb-.*-auth-token$/.test(k));
  if(!last || !hasSession) return false;
  signedInAs = last.id;
  resumedOffline = true;
  authReady = true;
  user = last;
  Cloud.userId = last.id;
  outbox = await Store.get(outboxKey(), []);
  splits = await Store.get(cacheKey(), {});
  cloudLoading = false;
  renderAuth();
  renderStatusBar();
  route();
  return true;
}

async function onSignedOut(){
  signedInAs = null;
  authReady = true;
  user = null;
  outbox = [];
  splits = await Store.get(SPLITS_KEY, {});
  cloudLoading = false;
  renderAuth();
  renderStatusBar();
  route();
}

async function init(){
  if(window.Cloud && Cloud.configured && !Cloud.enabled){
    toast('Could not reach the sync service — running offline');
  }
  renderAuth();
  route();   // "Loading…" until we know who you are
  await Store.adopt(SPLITS_KEY);
  if(!CLOUD){
    splits = await Store.get(SPLITS_KEY, {});
    cloudLoading = false;
    route();
    return;
  }
  Cloud.onAuthChange(async (event, session) => {
    if(session) onSignedIn(session);
    else if(event === 'INITIAL_SESSION' && await resumeOffline()) return;
    else if(event === 'SIGNED_OUT' || event === 'INITIAL_SESSION') onSignedOut();
  });
  // Catch up when coming back to the app or getting a connection back.
  const catchUp = async () => {
    if(!user || cloudLoading) return;
    await syncWithServer(false);
    rerender();
  };
  document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible') catchUp(); });
  window.addEventListener('online', () => { renderStatusBar(); catchUp(); });
  window.addEventListener('offline', renderStatusBar);
}
init();
