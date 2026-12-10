// 全部時段的月檔快取：這台裝置的 IndexedDB 存「月份 → sha、密文」，開 App 時月份目錄的 sha 沒變就不必重新下載。
// 用專屬連結的金鑰（不可匯出的 CryptoKey）加密，用途綁 billing/cache/v1；換了金鑰解不開就當沒有快取。
// 本機模式（npm start）不快取。
const CONTEXT = new TextEncoder().encode('billing/cache/v1');
let opening;

function database() {
  if (!opening) opening = new Promise((resolve, reject) => {
    const request = indexedDB.open('billing-months:' + new URL('./', location.href).pathname, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('months', { keyPath: 'month' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opening = null; reject(request.error); };
  });
  return opening;
}

async function run(mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('months', mode), request = action(tx.objectStore('months'));
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = tx.onabort = () => reject(tx.error || new Error('月檔快取讀寫失敗'));
  });
}

/** sha 相同才回傳快取的紀錄；沒有、版本不同或解不開回傳 null。 */
export async function get(key, month, sha) {
  try {
    const row = await run('readonly', (store) => store.get(month));
    if (!row || row.sha !== sha) return null;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: row.iv, additionalData: CONTEXT }, key, row.ct);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch { return null; }
}

/** 存一個月的紀錄；失敗（例如空間不足、無痕模式）就算了，下次照樣從網路讀。 */
export async function put(key, month, sha, items) {
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: CONTEXT }, key, new TextEncoder().encode(JSON.stringify(items)));
    await run('readwrite', (store) => store.put({ month, sha, iv, ct }));
  } catch { /* 快取只是加速 */ }
}

/** 金鑰被撤銷、忘記這台裝置時一起清掉。 */
export async function clear() {
  try { await run('readwrite', (store) => store.clear()); } catch { /* 沒有快取 */ }
}
