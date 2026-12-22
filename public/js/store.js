// 資料層：對外只提供幾個動作，底下換成本機端點或 GitHub Contents API。
//
// 檔案配置（私人 repo 或 local/data/）
//   settings.json              分類、人物、每月額度
//   records/2026-10.json       該月所有紀錄
//   notes.json                 記事（換濾心之類，不記金額與分類），不分月份
//   loan.json                  房貸撥款條件與存摺上的每筆扣款（已結清的歷史紀錄）
//
// GitHub 沒有推播，「即時」靠輪詢檔案 sha（帶 ETag，沒變時 304）。寫入必須帶目前 sha，
// 兩台手機同時改同個月會拿到 409，由 mutateFile 重讀重試。

import { readStored, writeStored, removeStored } from './storage.js?v=04dc2f4ef40baa43';
import { validDate, REPEATS } from './calc.js?v=04dc2f4ef40baa43';
import { GROUPS, KINDS } from './billing.js?v=04dc2f4ef40baa43';
import './link-key.js?v=04dc2f4ef40baa43';
import * as monthCache from './month-cache.js?v=04dc2f4ef40baa43';

const GITHUB_API = 'https://api.github.com';

export const isLocal = () =>
  ['127.0.0.1', 'localhost'].includes(location.hostname);

let session = null; // { owner, repo, branch, token }，只放記憶體
let apiKey = null; // Claude API key（選用），只放記憶體
let tokenExpires = null; // 發布時寫進 secret.json 的 token 到期時間（毫秒）
let cacheKey = null; // 專屬連結的金鑰，另外拿來加密這台裝置的月檔快取與沒存成功的那筆；本機模式沒有

function validSession(value) {
  return value && ['owner', 'repo', 'token'].every((key) => typeof value[key] === 'string' && value[key].trim()) &&
    (value.branch === undefined || typeof value.branch === 'string');
}

/** 失敗分三種：offline（離線）、token（失效或沒權限）、rate（請求太多）。label 給同步狀態，message 給提示。 */
function failure(code, label, message) {
  return Object.assign(new Error(message), { code, label });
}

/** 帶 token 呼叫 GitHub；連不上、401、403、429 轉成上面三種失敗，其他狀態交給呼叫端。 */
async function github(url, init = {}) {
  let res;
  // 20 秒沒回應就當連不上：不逾時的話表單會一直鎖在「儲存中…」。
  const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 20_000);
  try {
    res = await fetch(url, { cache: 'no-store', signal: abort.signal, ...init,
      headers: { Authorization: `Bearer ${session.token}`, Accept: 'application/vnd.github+json', ...init.headers } });
  } catch {
    throw failure('offline', '離線', '離線：連不上 GitHub，恢復網路後再試');
  } finally { clearTimeout(timer); }
  if (res.status === 401) throw failure('token', 'token 失效', 'GitHub token 已失效：請在電腦換新 token 後重新發布');
  if (res.status === 429 || (res.status === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')))) {
    const wait = Number(res.headers.get('retry-after')) * 1000 || Number(res.headers.get('x-ratelimit-reset')) * 1000 - Date.now();
    throw failure('rate', '請求太多', `GitHub 請求太多，${wait > 0 ? `約 ${Math.ceil(wait / 60000)} 分鐘後` : '稍後'}再試`);
  }
  if (res.status === 403) throw failure('token', 'token 無權限', 'GitHub 拒絕存取：token 沒有這個帳本 repo 的權限');
  return res;
}

/** 本機伺服器沒開時 fetch 只會丟英文錯誤，改成看得懂的。 */
async function local(url, init) {
  try { return await fetch(url, { cache: 'no-store', ...init }); }
  catch { throw failure('offline', '離線', '連不上本機伺服器，請確認 npm start 還在執行'); }
}

function contentsUrl(path) {
  if (!session) throw new Error('尚未解鎖');
  const base = `${GITHUB_API}/repos/${encodeURIComponent(session.owner)}/${encodeURIComponent(session.repo)}/contents/${path}`;
  return session.branch ? `${base}?ref=${encodeURIComponent(session.branch)}` : base;
}

/* ---------- 登入 ---------- */

export const SECRET_CONTEXT = 'billing/secret/v2';

/** 用專屬連結的金鑰（CryptoKey）解開 secret.json 裡的 token。 */
export async function unlock(key) {
  if (isLocal()) {
    session = { local: true };
    return;
  }
  // 只有 404 是網站還沒設定；連不上、5xx、429 等其他失敗都算連不到，app.js 等網路恢復、回到 App 時自動再試。
  // 不能反過來把沒見過的狀態碼當成沒設定：那句說明會叫人重跑 setup，所有連結就得重發。
  const unreachable = () => failure('offline', '離線', '連不到網站，網路恢復後會自動再試');
  const res = await fetch('secret.json', { cache: 'no-store' }).catch(() => { throw unreachable(); });
  if (res.status === 404) throw new Error('找不到 secret.json');
  if (!res.ok) throw unreachable();
  const box = await res.json();
  if (box?.v !== 2 || !Array.isArray(box.slots)) throw new Error('網站尚未改用專屬連結，請在電腦執行 npm run link 後重新發布。');
  const unlocked = JSON.parse(await LinkKey.openAny(key, box.slots, SECRET_CONTEXT));
  if (!validSession(unlocked)) throw new Error('登入設定格式錯誤');
  session = unlocked;
  apiKey = typeof unlocked.apiKey === 'string' && unlocked.apiKey.startsWith('sk-ant-') ? unlocked.apiKey : null;
  tokenExpires = Date.parse(box.expires) || null;
  cacheKey = key;
}

/** 金鑰被撤銷時連同月檔快取、沒存成功的那筆一起清掉。 */
export const clearCache = () => Promise.all([setPending(null), monthCache.clear()]);

/* ---------- 沒存成功的那筆：加密留在這台裝置，App 被關掉也帶得回來 ---------- */

const PENDING = 'billing-pending';
const PENDING_CONTEXT = 'billing/pending/v1';

let pendingSaving = Promise.resolve();

/**
 * 存進（record）或移出（null）這台裝置：用專屬連結的金鑰加密後放 localStorage，依呼叫順序完成，舊的不會蓋掉新的。
 * 本機模式沒有金鑰，只留在記憶體的表單。
 */
export function setPending(record) {
  pendingSaving = pendingSaving.then(async () => {
    if (!record || !cacheKey) return removeStored(PENDING);
    try { writeStored(PENDING, JSON.stringify(await LinkKey.seal(cacheKey, JSON.stringify(record), PENDING_CONTEXT))); }
    catch { removeStored(PENDING); }
  });
  return pendingSaving;
}

/** 上次沒存成功的那筆；沒有或解不開（換了連結）回傳 null。 */
export async function pending() {
  const box = cacheKey && readStored(PENDING);
  if (!box) return null;
  try { return JSON.parse(await LinkKey.open(cacheKey, JSON.parse(box), PENDING_CONTEXT)); }
  catch { removeStored(PENDING); return null; }
}

/** token 還剩幾天到期（不足一天算一天）；不知道到期日時回傳 null。 */
export function tokenDaysLeft(now = Date.now()) {
  return tokenExpires === null ? null : Math.ceil((tokenExpires - now) / 86400000);
}

/** 到期日（台灣日期 YYYY-MM-DD），給提示用。 */
export const tokenExpiryDate = () => tokenExpires && new Date(tokenExpires).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });

/** Claude API key；本機模式向本機伺服器要 local/credentials.json 裡的 key。沒有設定時回傳 null。 */
export async function aiKey() {
  if (!isLocal()) return apiKey;
  if (apiKey) return apiKey;
  try {
    const res = await fetch('/api/local-ai', { cache: 'no-store' });
    if (res.ok) apiKey = (await res.json()).apiKey || null;
  } catch { /* 本機沒有設定 AI */ }
  return apiKey;
}

/**
 * 本機模式按同步時，請本機伺服器先把線上帳本抓到 local/data。
 * 回傳更新的檔案數；不是本機或測試資料目錄（409）回傳 0，抓不到則丟出錯誤。
 */
export async function pullCloud() {
  if (!isLocal()) return 0;
  const res = await local('/api/pull', { method: 'POST' });
  const body = await res.json().catch(() => ({}));
  if (res.status === 409) return 0;
  if (!res.ok) throw new Error(body.error || `抓線上失敗（${res.status}）`);
  return body.result?.changed || 0;
}

/* ---------- 底層讀寫 ---------- */

async function readFile(path) {
  if (isLocal()) {
    const res = await local(`/api/data/${path}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`本機讀取失敗（${res.status}）`);
    return { text: await res.text(), sha: res.headers.get('ETag') };
  }

  const res = await github(contentsUrl(path));
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub 讀取失敗（${res.status}）`);
  const data = await res.json();
  return { text: decodeBase64(data.content), sha: data.sha };
}

async function writeFile(path, text, sha) {
  if (isLocal()) {
    const res = await local(`/api/data/${path}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...(sha ? { 'If-Match': sha } : { 'If-None-Match': '*' }) },
      body: text,
    });
    if (res.status === 409) {
      const err = new Error('conflict');
      err.conflict = true;
      throw err;
    }
    if (!res.ok) throw new Error(`本機寫入失敗（${res.status}）`);
    return res.headers.get('ETag');
  }

  const payload = { message: `更新 ${path}`, content: encodeBase64(text) };
  if (sha) payload.sha = sha;
  if (session.branch) payload.branch = session.branch;

  const res = await github(contentsUrl(path).split('?')[0], {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (res.status === 409 || res.status === 422) {
    const err = new Error('conflict');
    err.conflict = true;
    throw err;
  }
  if (!res.ok) throw new Error(`GitHub 寫入失敗（${res.status}）`);
  return (await res.json()).content?.sha ?? null;
}

/**
 * 讀最新版 → edit 改 → 帶 sha 寫回。撞到 409（另一支手機剛改）就等 0.5、1.5 秒（加一點亂數錯開）重讀再試，共三次。
 * edit(最新資料) 回傳要寫的內容，回傳 false 代表不寫。成功回傳 { value, sha }（寫入後的版本），不寫回傳 false。
 */
export async function mutateFile(read, edit, write) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, [500, 1500][attempt - 1] * (0.75 + Math.random() / 2)));
    const fresh = await read();
    const value = edit(fresh);
    if (value === false) return false;
    try {
      return { value, sha: await write(value, fresh.sha) };
    } catch (err) {
      if (!err.conflict) throw err;
    }
  }
  throw new Error('另一支手機正在修改，請稍後再試一次');
}

function decodeBase64(b64) {
  const clean = b64.replace(/\s/g, '');
  const bytes = Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/* ---------- 記錄 ---------- */

const emptyMonth = (month) => ({ month, items: [] });

export function validateItems(items, month) {
  const ids = new Set();
  if (!Array.isArray(items)) throw new Error(`${month} 的資料格式損毀`);
  for (const it of items) {
    if (!it || typeof it.id !== 'string' || !it.id || ids.has(it.id) ||
        !['expense', 'income'].includes(it.type) || !Number.isSafeInteger(it.amount) || it.amount <= 0 ||
        typeof it.date !== 'string' || !validDate(it.date) || !it.date.startsWith(`${month}-`) ||
        typeof it.category !== 'string' || !it.category.trim() ||
        (it.by !== undefined && typeof it.by !== 'string') ||
        (it.note !== undefined && typeof it.note !== 'string') ||
        (it.from !== undefined && typeof it.from !== 'string') ||
        (it.kind !== undefined && !KINDS.includes(it.kind)) ||
        (it.billingGroup !== undefined && !GROUPS.includes(it.billingGroup)) ||
        (it.createdAt !== undefined && typeof it.createdAt !== 'string')) {
      throw new Error(`${month} 的資料格式損毀`);
    }
    ids.add(it.id);
  }
}

/** 讀某個月。回傳 { month, items, sha }，沒有資料時 items 為空陣列。 */
export async function loadMonth(month) {
  const path = `records/${month}.json`;
  const found = await readFile(path);
  if (!found) return { ...emptyMonth(month), sha: null };
  let data;
  try {
    data = JSON.parse(found.text);
    if (!data) throw new Error('invalid records');
    validateItems(data.items, month);
  } catch {
    throw new Error(`${month} 的資料格式損毀`);
  }
  if (cacheKey && found.sha) void monthCache.put(cacheKey, month, found.sha, data.items);
  return { month, items: data.items, sha: found.sha };
}

/** 全部時段用：月份目錄給的 sha 和這台裝置的快取相同就不下載。 */
export async function loadMonthAt(month, sha) {
  const items = cacheKey && await monthCache.get(cacheKey, month, sha);
  return items ? { month, items, sha } : loadMonth(month);
}

/** 寫某個月。sha 為 null 表示新檔；回傳寫入後的 sha。 */
export async function saveMonth(month, items, sha) {
  validateItems(items, month);
  const payload = JSON.stringify({ month, items, updatedAt: new Date().toISOString() }, null, 2);
  const written = await writeFile(`records/${month}.json`, payload, sha);
  if (cacheKey && written) void monthCache.put(cacheKey, month, written, items);
  return written;
}

/* ---------- 記事 ---------- */

export function validateNotes(items) {
  const ids = new Set();
  if (!Array.isArray(items)) throw new Error('記事的資料格式損毀');
  for (const it of items) {
    if (!it || typeof it.id !== 'string' || !it.id || ids.has(it.id) ||
        typeof it.date !== 'string' || !validDate(it.date) ||
        typeof it.note !== 'string' || !it.note.trim() ||
        (it.by !== undefined && typeof it.by !== 'string') ||
        (it.repeat !== undefined && !Object.hasOwn(REPEATS, it.repeat)) ||
        (it.createdAt !== undefined && typeof it.createdAt !== 'string')) {
      throw new Error('記事的資料格式損毀');
    }
    ids.add(it.id);
  }
}

/** 讀全部記事。回傳 { items, sha }，還沒有記事時 items 為空陣列。 */
export async function loadNotes() {
  const found = await readFile('notes.json');
  if (!found) return { items: [], sha: null };
  try {
    const data = JSON.parse(found.text);
    validateNotes(data?.items);
    return { items: data.items, sha: found.sha };
  } catch {
    throw new Error('記事的資料格式損毀');
  }
}

export async function saveNotes(items, sha) {
  validateNotes(items);
  return writeFile('notes.json', JSON.stringify({ items, updatedAt: new Date().toISOString() }, null, 2), sha);
}

/* ---------- 房貸 ---------- */

/** loan.json：撥款條件與存摺上的每筆扣款，利息由 billing.loanSchedule 計算。 */
export function validateLoan(loan) {
  const ok = loan && loan.version === 1 && Number.isSafeInteger(loan.principal) && loan.principal > 0 && Number.isInteger(loan.months) && loan.months > 0 &&
    Number.isFinite(loan.firstRate) && Array.isArray(loan.payments) && loan.payments.every((p) => Array.isArray(p) && validDate(p[0]) &&
      ['月繳', '提前還本'].includes(p[1]) && Number.isSafeInteger(p[2]) && p[2] > 0);
  if (!ok) throw new Error('房貸的資料格式損毀');
}

/** 讀房貸紀錄；沒有時回傳 null。 */
export async function loadLoan() {
  const found = await readFile('loan.json');
  if (!found) return null;
  let loan;
  try { loan = JSON.parse(found.text); } catch { throw new Error('房貸的資料格式損毀'); }
  validateLoan(loan);
  return loan;
}

/* ---------- 設定 ---------- */

export async function loadSettings() {
  const found = await readFile('settings.json');
  if (!found) return { settings: null, sha: null };
  return { settings: JSON.parse(found.text), sha: found.sha };
}

export async function saveSettings(settings, sha) {
  const payload = JSON.stringify(settings, null, 2);
  return writeFile('settings.json', payload, sha);
}

/* ---------- 月份目錄 ---------- */

let monthList = null; // 上次的月份目錄 { url, etag, list }：沒變時 GitHub 回 304，不算額度

/** 目錄只列出月份與版本，年表同步只重讀有變更的月檔。 */
export async function listMonths() {
  if (isLocal()) {
    const res = await local('/api/months');
    if (!res.ok) throw new Error('無法讀取月份目錄');
    return res.json();
  }
  const url = contentsUrl('records'), cached = monthList?.url === url ? monthList : null;
  const res = await github(url, cached ? { headers: { 'If-None-Match': cached.etag } } : {});
  if (res.status === 304 && cached) return cached.list;
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`無法讀取月份目錄（${res.status}）`);
  const files = await res.json();
  if (!Array.isArray(files)) throw new Error('月份目錄格式錯誤');
  const list = files.filter((f) => f.type === 'file' && /^\d{4}-(?:0[1-9]|1[0-2])\.json$/.test(f.name))
    .map((f) => ({ month: f.name.slice(0, 7), sha: f.sha }));
  const etag = res.headers.get('etag');
  monthList = etag ? { url, etag, list } : null;
  return list;
}

/* ---------- 輪詢 ---------- */

/**
 * 訂閱別人的變更。回傳取消訂閱的函式。
 * onError 只在狀態改變時呼叫：開始失敗時帶 failure（離線、token、請求太多），恢復時帶 null。
 * currentSha() 是畫面上資料的版本（載入或自己寫入後的 sha）：雲端還是這一版就不用重讀。
 * 每輪帶上次的 ETag 問，沒變 GitHub 回 304（不算額度、不下載內容）。
 */
export function watch(month, onChange, onError = () => {}, currentSha = () => undefined) {
  if (isLocal()) return () => {};
  const path = `records/${month}.json`;
  let stopped = false;
  let running = false;
  // 只有回呼成功套用的版本才算已同步；讀取或寫入本身不能提前確認。
  let appliedSha = Symbol('尚未同步');
  let etag = null;
  let seen;
  let failed = null;
  const report = (error) => {
    if ((error?.code || null) === failed) return;
    failed = error?.code || null;
    onError(error);
  };

  const tick = async () => {
    if (stopped || running || !session || document.visibilityState === 'hidden') return;
    running = true;
    try {
      const res = await github(contentsUrl(path), etag ? { headers: { 'If-None-Match': etag } } : {});
      if (stopped || (!res.ok && ![304, 404].includes(res.status))) return;
      report(null);
      if (res.status === 404) { seen = null; etag = null; }
      else if (res.status !== 304) { seen = (await res.json()).sha; etag = res.headers.get('etag'); }
      if (stopped || seen === appliedSha) return;
      if (seen === currentSha()) { appliedSha = seen; return; }
      await onChange(seen);
      if (!stopped) appliedSha = seen;
    } catch (err) {
      // 離線、token、請求太多要讓畫面知道；套用失敗（例如正在存檔）就下一輪再試。
      if (!stopped && err.code) report(err);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(tick, 10000);
  const onVisible = () => {
    if (document.visibilityState === 'visible') tick();
  };
  document.addEventListener('visibilitychange', onVisible);
  tick();

  return () => {
    stopped = true;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
