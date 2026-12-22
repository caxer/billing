// 這個月有哪些紀錄。寫入一律走 mutate()，因為兩支手機可能同時改。

import * as store from './store.js?v=04dc2f4ef40baa43';
import { monthKey } from './calc.js?v=04dc2f4ef40baa43';

let month = monthKey();
let items = [];
let sha = null; // items 對應的雲端版本：載入、重讀或自己寫入後的 sha，輪詢比對用
const listeners = new Set();
let revision = 0;
let loadSequence = 0;
let writes = Promise.resolve();

export const currentMonth = () => month;
export const allItems = () => items;
export const currentSha = () => sha;

export function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify() {
  for (const fn of listeners) fn(items);
}

/** 切換月份並重新載入。回傳目前紀錄。reading 是呼叫端已經先送出的讀取（開啟時和設定同時讀）。 */
export async function load(target = month, reading = store.loadMonth(target)) {
  const request = ++loadSequence;
  revision++;
  let data;
  for (;;) {
    const readingRevision = revision;
    data = await reading;
    if (request !== loadSequence) return items;
    // 載入期間若有寫入完成，再讀一次，避免用寫入前的快照覆蓋資料。
    if (readingRevision === revision) break;
    reading = store.loadMonth(target);
  }
  month = target;
  items = data.items;
  sha = data.sha;
  revision++;
  notify();
  return items;
}

/** 別人改了資料時重新載入；過期的讀取拋錯，讓訂閱下一輪重試。 */
export async function reload() {
  const target = month;
  const request = revision;
  const data = await store.loadMonth(target);
  if (target !== month || request !== revision) throw new Error('資料讀取期間有變更，稍後重試');
  sha = data.sha;
  if (JSON.stringify(data.items) === JSON.stringify(items)) return false;
  revision++;
  items = data.items;
  notify();
  return true;
}

/**
 * 改紀錄。fn 直接改傳入的陣列；回傳 false 代表取消，不會寫入。
 * 撞到 409 就重讀重試（store.mutateFile），最多三次。
 */
export const mutate = (fn) => mutateMonth(month, fn);

/** 排進寫入佇列，等前面的寫入做完才執行。 */
function queued(task) {
  const operation = writes.then(task);
  writes = operation.catch(() => {});
  return operation;
}

/** 改任一個月份的紀錄，和本月的寫入排在同一個佇列。 */
export const mutateMonth = (target, fn) => queued(() => writeMutation(target, fn));

async function writeMutation(target, fn) {
  const written = await store.mutateFile(() => store.loadMonth(target), (fresh) => {
    const draft = structuredClone(fresh.items);
    return fn(draft) === false ? false : draft;
  }, (draft, base) => store.saveMonth(target, draft, base));
  if (!written) return false;
  if (month === target) {
    revision++;
    items = written.value;
    sha = written.sha;
    notify();
  }
  return true;
}

/** 新紀錄補上 id 與建立時間。 */
export const stamp = (entry) => ({ ...entry, id: crypto.randomUUID(), createdAt: new Date().toISOString() });

/**
 * 新增一筆（先用 stamp 給好 id），存進日期所在的月份。同一個 id 已經在了（上次其實存成功，只是沒收到回應）
 * 就不再寫、不會多一筆，重讀這個月讓畫面看得到。
 */
export async function add(record) {
  const target = record.date.slice(0, 7);
  if (await mutateMonth(target, (list) => !list.some((it) => it.id === record.id) && list.push(record))) return;
  if (target === month) await load(month);
}

/** 把某月 match 挑中的紀錄換成 entries（空陣列就是拿掉），一次寫入：按兩次、兩支手機都按，也只有一份。 */
export const replaceMany = (target, match, entries) => mutateMonth(target, (list) => {
  list.splice(0, list.length, ...list.filter((it) => !match(it)), ...entries.map(stamp));
});

/** 依 id 移除或更新；找不到回傳 false。 */
export const remove = (id) => mutate((list) => {
  const i = list.findIndex((it) => it.id === id);
  if (i < 0) return false;
  list.splice(i, 1);
});

export async function update(id, patch) {
  const from = month;
  const target = patch.date?.slice(0, 7) ?? from;
  if (target === from) {
    return mutateMonth(from, (list) => {
      const it = list.find((x) => x.id === id);
      if (!it) return false;
      Object.assign(it, patch);
    });
  }
  // 日期改到別的月份：先寫進新月份再從原月份移除，中途失敗頂多多一筆，不會遺失。
  // 原紀錄從雲端重讀（不用本機快取），免得蓋掉別台裝置剛改的值；新月份已有同 id（上次搬到一半）就取代。
  const it = (await queued(() => store.loadMonth(from))).items.find((x) => x.id === id);
  if (!it) return false;
  const moved = { ...it, ...patch };
  await mutateMonth(target, (list) => {
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) list.push(moved);
    else list[i] = moved;
  });
  const removed = await mutateMonth(from, (list) => {
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) return false;
    list.splice(i, 1);
  });
  // 原紀錄已被另一支手機刪掉：撤回剛寫進新月份的那筆。
  if (!removed) {
    await mutateMonth(target, (list) => {
      const i = list.findIndex((x) => x.id === id);
      if (i < 0) return false;
      list.splice(i, 1);
    });
  }
  return removed;
}
