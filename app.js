"use strict";

const DATA_URL = "https://api.github.com/repos/hiro8880343/x-post-helper/contents/bundle.enc?ref=data";
// 本ポストの URL を PC へ返す先 (非公開リポジトリ。合鍵はこのリポジトリだけに書き込める)
const RESULTS_URL = "https://api.github.com/repos/hiro8880343/x-post-results/contents/urls/";
// コミュニティ投稿のカード（PC の community.py phone が community ブランチに置く。X 投稿とは別のファイル）
const COMM_URL = "https://api.github.com/repos/hiro8880343/x-post-helper/contents/community.enc?ref=community";
const COMM_DONE_URL = "https://api.github.com/repos/hiro8880343/x-post-results/contents/community/";

/* ---------- 保存 (IndexedDB) ---------- */
let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("x-helper", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}
async function kvGet(key) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const req = d.transaction("kv").objectStore("kv").get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function kvSet(key, value) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction("kv", "readwrite");
    tx.objectStore("kv").put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ---------- 状態 ---------- */
const state = {
  key: null,        // CryptoKey の元になる base64url 文字列
  handle: "",       // X の ID
  bundle: null,     // { created, sets: [...] }
  done: {},         // id -> 完了日時 (受信し直しても残る = 二重投稿防止)
  step: {},         // id -> 1 | 2 | 3
  edits: {},        // id -> スマホで直した内容 (PC の元データとの差分)
  xToken: "",       // URL を PC へ返すための合鍵
  urls: {},         // id -> { url, main, sent } 本ポストの URL
  tab: "x",         // "x" = X 投稿、"comm" = コミュニティ投稿
  comm: null,       // { created, cards: [{ id, at, kind, body, title, images: [{name, mime, data}] }] }
  commEtag: "",
  commDone: {},     // カード id -> { at, sent } 「投稿した」を押した日時（PC へ送れたら sent）
  urlError: "",
  editingId: null,  // 編集画面を開いているセットの id
  etag: "",
  justConnected: false,
  syncing: false,
};

async function loadState() {
  for (const name of ["key", "handle", "bundle", "done", "step", "edits", "etag", "xToken", "urls", "tab", "comm", "commEtag", "commDone"]) {
    const value = await kvGet(name);
    if (value !== undefined) state[name] = value;
  }
}

/* ---------- 部品 ---------- */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node[k] = v;
  }
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}
let toastTimer;
function toast(message) {
  const t = document.getElementById("toast");
  t.textContent = message;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function b64urlToBytes(s) {
  return b64ToBytes(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
}
const blobCache = new Map();
function imageUrl(set) {
  if (!blobCache.has(set.id)) {
    const blob = new Blob([b64ToBytes(set.image.data)], { type: set.image.mime });
    blobCache.set(set.id, URL.createObjectURL(blob));
  }
  return blobCache.get(set.id);
}
function releaseImage(id) {
  if (blobCache.has(id)) URL.revokeObjectURL(blobCache.get(id));
  blobCache.delete(id);
}

/* ---------- 編集と点検 (PC の phone_send.py と同じ基準) ---------- */
const MAX_WEIGHT = 280;
const URL_WEIGHT = 23;
const URL_PATTERN = /(https?:\/\/|www\.)\S*/gi;
const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

function textWeight(text) {
  let total = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const narrow = cp <= 0x10ff || (cp >= 0x2000 && cp <= 0x200d)
      || (cp >= 0x2010 && cp <= 0x201f) || (cp >= 0x2032 && cp <= 0x2037);
    total += narrow ? 1 : 2;
  }
  return total;
}
function xLength(text) {
  let total = 0;
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    total += textWeight(text.slice(last, match.index)) + URL_WEIGHT;
    last = match.index + match[0].length;
  }
  return total + textWeight(text.slice(last));
}
// 広告表示のため、リプライの文章の末尾に「 #PR」を付け、次の行にリンク (すでに PR 表記があれば付けない)。
// PC の phone_send.py の reply_text と同じ規則。
const PR_LABEL = "#PR";
const PR_PATTERN = /(?<![A-Za-z])(PR|ＰＲ)(?![A-Za-z])/;
function replyText(reply, link) {
  const body = PR_PATTERN.test(reply) ? reply : `${reply} ${PR_LABEL}`;
  return `${body}\n${link}`;
}
function hasUrl(text) {
  return /(https?:\/\/|www\.)\S*/i.test(text);
}
function zenkaku(weight) {
  return Math.ceil(weight / 2);
}
function effective(raw) {
  return { ...raw, ...(state.edits[raw.id] || {}) };
}
function validateEdit(draft, raw) {
  const errors = [];
  const { main, reply, link, image } = draft;
  if (!main) errors.push("本文が空です");
  if (hasUrl(main)) errors.push("本文にリンクが入っています (本文は文章だけにします)");
  if (!reply) errors.push("リプライの文章が空です");
  if (hasUrl(reply)) errors.push("リプライの文章にリンクが入っています (リンクは「リンク」の欄に書きます)");
  if (main && main.replace(/\s+/g, "") === reply.replace(/\s+/g, "")) {
    errors.push("本文とリプライの文章が同じです (リプライの文章を変えてください)");
  }
  const others = state.bundle.sets.filter((s) => s.id !== raw.id).map((s) => effective(s).main);
  if (main && others.includes(main)) errors.push("ほかのセットと本文が同じです");
  let validLink = false;
  try {
    const parsed = new URL(link);
    validLink = ["http:", "https:"].includes(parsed.protocol) && Boolean(parsed.host) && !/\s/.test(link);
  } catch { /* 下でエラーにする */ }
  if (!link) errors.push("リンクが空です");
  else if (!validLink) errors.push("リンクの形が正しくありません");
  if (xLength(main) > MAX_WEIGHT) errors.push(`本文が長すぎます (全角 ${zenkaku(xLength(main))} 文字相当、上限 140)`);
  const combined = replyText(reply, link);
  if (xLength(combined) > MAX_WEIGHT) errors.push(`リプライが長すぎます (#PR とリンク込みで全角 ${zenkaku(xLength(combined))} 文字相当、上限 140)`);
  if (!IMAGE_MIMES.includes(image.mime)) {
    errors.push("使えない画像形式です (jpg / png / webp / gif)");
  } else {
    const bytes = Math.floor(image.data.length * 3 / 4);
    const limit = image.mime === "image/gif" ? 15 : 5;
    if (bytes > limit * 1024 * 1024) errors.push(`画像が大きすぎます (上限 ${limit}MB)`);
  }
  return errors;
}
async function saveEdit(raw, draft) {
  const edit = {};
  for (const field of ["main", "reply", "link"]) {
    if (draft[field] !== raw[field]) edit[field] = draft[field];
  }
  if (draft.image.data !== raw.image.data) edit.image = draft.image;
  if (Object.keys(edit).length) state.edits[raw.id] = edit;
  else delete state.edits[raw.id];
  releaseImage(raw.id);
  await kvSet("edits", state.edits);
}
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/* ---------- 受信 ---------- */
async function decrypt(buffer) {
  const key = await crypto.subtle.importKey("raw", b64urlToBytes(state.key), "AES-GCM", false, ["decrypt"]);
  const bytes = new Uint8Array(buffer);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

async function sync(manual) {
  if (!state.key || state.syncing) return;
  state.syncing = true;
  const errorBefore = state.syncError;
  let changed = false;
  renderSyncButton();
  // 入力中や操作中に画面を作り直さないよう、変化があったときだけ描き直す
  if (!state.bundle && state.handle) render();
  try {
    const headers = { Accept: "application/vnd.github.raw+json" };
    if (state.etag && state.bundle) headers["If-None-Match"] = state.etag;
    const res = await fetch(window.__DATA_URL || DATA_URL, { headers, cache: "no-store" });
    if (res.status === 304) {
      if (manual) toast("新しいデータはありません");
    } else if (res.status === 404) {
      if (manual) toast("まだ PC から何も送られていません");
    } else if (!res.ok) {
      throw new Error(`受信に失敗しました (${res.status})。少し待ってからもう一度お試しください。`);
    } else {
      let bundle;
      try {
        bundle = await decrypt(await res.arrayBuffer());
      } catch {
        throw new Error("データを開けませんでした。PC の「スマホと接続」の QR コードを読み取り直してください。");
      }
      const isNew = !state.bundle || bundle.created !== state.bundle.created;
      changed = isNew;
      state.bundle = bundle;
      state.etag = res.headers.get("ETag") || "";
      // 新しいデータに無くなったセットの編集と途中経過を片付ける (「済」は二重投稿防止のため残す)
      const ids = new Set(bundle.sets.map((s) => s.id));
      for (const id of Object.keys(state.edits)) if (!ids.has(id)) delete state.edits[id];
      for (const id of Object.keys(state.step)) if (!ids.has(id)) delete state.step[id];
      blobCache.forEach((_, id) => releaseImage(id));
      await kvSet("edits", state.edits);
      await kvSet("step", state.step);
      await kvSet("bundle", bundle);
      await kvSet("etag", state.etag);
      if (isNew) toast(`${bundle.sets.length} セットを受け取りました`);
    }
    state.syncError = "";
  } catch (e) {
    state.syncError = e.message.includes("Failed to fetch")
      ? "インターネットにつながりません。保存済みのデータを表示しています。" : e.message;
  } finally {
    await syncCommunity(manual);
    state.syncing = false;
    renderSyncButton();
    flushUrls();
    flushCommDone();  // 送れていない URL があれば送り直す
    // 編集中は入力を消さないよう描き直さない (閉じたときに反映される)
    if (state.handle && !state.editingId && (changed || state.commChanged || !state.bundle || state.syncError !== errorBefore)) render();
    state.commChanged = false;
  }
}

/* ---------- コミュニティ投稿のカード ---------- */
async function syncCommunity(manual) {
  try {
    const headers = { Accept: "application/vnd.github.raw+json" };
    if (state.commEtag && state.comm) headers["If-None-Match"] = state.commEtag;
    const res = await fetch(window.__COMM_URL || COMM_URL, { headers, cache: "no-store" });
    if (res.status === 304 || res.status === 404) return;
    if (!res.ok) throw new Error(`コミュニティのカードを受信できませんでした (${res.status})`);
    const comm = await decrypt(await res.arrayBuffer());
    const isNew = !state.comm || comm.created !== state.comm.created;
    state.comm = comm;
    state.commEtag = res.headers.get("ETag") || "";
    commCache.forEach((u) => URL.revokeObjectURL(u));
    commCache.clear();
    await kvSet("comm", comm);
    await kvSet("commEtag", state.commEtag);
    if (isNew) {
      state.commChanged = true;
      if (manual || state.tab === "comm") toast(`コミュニティのカード ${comm.cards.length} 枚を受け取りました`);
    }
  } catch (e) {
    if (!e.message.includes("Failed to fetch")) state.syncError = e.message;
  }
}
const commCache = new Map();
function commImageUrl(card, i) {
  const k = `${card.id}/${i}`;
  if (!commCache.has(k)) {
    const img = card.images[i];
    commCache.set(k, URL.createObjectURL(new Blob([b64ToBytes(img.data)], { type: img.mime })));
  }
  return commCache.get(k);
}
async function saveCommImages(card) {
  // 2026-12-03 ユーザー「画像をどこに保存すればいいかわからない」→ 共有の画面を出さず、スマホの「ダウンロード」へ直接保存する。
  // YouTube の画像選びでは「最近」の一番上に出る（Google フォトでは「ライブラリ」→「Download」）
  for (let i = 0; i < card.images.length; i++) {
    const a = el("a", { href: commImageUrl(card, i), download: card.images[i].name });
    document.body.append(a);
    a.click();
    a.remove();
    await new Promise((r) => setTimeout(r, 400));   // 続けて保存すると止められることがあるので少しあける
  }
  toast(`画像 ${card.images.length} 枚を「ダウンロード」に保存しました。YouTube の画像選びで「最近」の上に出ます（1 から順に選ぶ）`);
}
async function shareCommImages(card) {
  // 予備: 共有の画面で、ほかのアプリへ直接渡す
  const files = card.images.map((img) => new File([b64ToBytes(img.data)], img.name, { type: img.mime }));
  if (!(navigator.canShare && navigator.canShare({ files }))) return toast("この端末では共有できません");
  try { await navigator.share({ files }); } catch (e) { if (e.name !== "AbortError") toast("共有できませんでした"); }
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = el("textarea", { value: text });
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}
async function putCommDone(id, at) {
  const url = (window.__COMM_DONE_URL || COMM_DONE_URL) + id + ".json";
  const headers = { Authorization: `Bearer ${state.xToken}`, Accept: "application/vnd.github+json" };
  const body = { message: "Community post done", content: toBase64(JSON.stringify({ id, done: at })) };
  let res = await fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });
  if (res.status === 409 || res.status === 422) {
    const current = await fetch(url, { headers, cache: "no-store" });
    if (current.ok) body.sha = (await current.json()).sha;
    res = await fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });
  }
  if (!res.ok) throw new Error(`「投稿した」を PC へ送れませんでした (${res.status})`);
}
async function flushCommDone() {
  if (!state.xToken) return;
  for (const [id, entry] of Object.entries(state.commDone)) {
    if (entry.sent) continue;
    try {
      await putCommDone(id, entry.at);
      entry.sent = true;
      await kvSet("commDone", state.commDone);
    } catch {
      break;   // つながったときに送り直す
    }
  }
}
async function markCommDone(card) {
  state.commDone[card.id] = { at: new Date().toISOString(), sent: false };
  await kvSet("commDone", state.commDone);
  toast("投稿済みにしました");
  render();
  scrollTo(0, 0);
  flushCommDone();
}
async function undoCommDone(card) {
  if (!confirm("このカードを「まだ」に戻しますか？")) return;
  delete state.commDone[card.id];
  await kvSet("commDone", state.commDone);
  render();
}
function commWhen(at) {
  const d = new Date(at);
  const days = ["日", "月", "火", "水", "木", "金", "土"];
  return `${d.getMonth() + 1}/${d.getDate()}（${days[d.getDay()]}）${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function viewCommCard(card, open) {
  const done = state.commDone[card.id];
  const kind = card.kind === "illust" ? "リンクなし" : "リンク付き";
  const box = el("section", { class: "card" },
    el("h2", {}, `${commWhen(card.at)} ・ ${kind}`),
    done ? el("p", { class: "tag ok" }, `✓ 投稿済み（${commWhen(done.at)} に押しました）`) : null);
  if (!open) {
    box.append(el("p", { class: "sub" }, `画像 ${card.images.length} 枚 ・ ${card.body.split("\n")[0]}`));
    if (done) box.append(el("button", { class: "second small", onclick: () => undoCommDone(card) }, "まだに戻す"));
    return box;
  }
  const grid = el("div", { class: "grid" });
  card.images.forEach((_, i) => grid.append(el("div", { class: "cell" },
    el("img", { class: "thumb", src: commImageUrl(card, i), alt: `${i + 1}枚目` }), el("span", { class: "num" }, String(i + 1)))));
  box.append(
    el("p", { class: "sub" }, `① 画像 ${card.images.length} 枚を保存 → ② 本文をコピー → ③ YouTube アプリで投稿（画像は 1 から順に選ぶ）`),
    grid,
    el("button", { onclick: () => saveCommImages(card) }, `① 画像 ${card.images.length} 枚を保存`),
    el("p", { class: "sub" }, "保存先はスマホの「ダウンロード」です。選ぶ場所はなく、押すだけで保存されます。初めてのときに「複数のファイルをダウンロード」と聞かれたら「許可」を押してください。"),
    el("button", { class: "second", onclick: () => shareCommImages(card) }, "（予備）共有でほかのアプリに渡す"),
    el("div", { class: "quote" }, card.body),
    el("button", { onclick: async () => toast((await copyText(card.body)) ? "本文をコピーしました" : "コピーできませんでした") }, "② 本文をコピー"),
    el("a", { class: "btn second", href: "https://www.youtube.com/", target: "_blank", rel: "noopener" }, "③ YouTube を開く"),
    el("button", { class: "second", onclick: () => markCommDone(card) }, "投稿した（予約した）"));
  return box;
}
function viewCommunity() {
  const cards = state.comm?.cards ?? [];
  const wrap = el("div", {});
  // 作品の URL と自分で用意した画像を PC へ送る画面（2027-01-02）
  wrap.append(el("a", { class: "btn second", href: "make.html" }, "＋ 作品の投稿を作る（URL と画像を PC へ送る）"));
  if (!cards.length) {
    wrap.append(el("section", { class: "card" }, el("h2", {}, "コミュニティのカードはまだありません"),
      el("p", { class: "sub" }, "PC で下書きを作ると、夜の作業でここへ届きます。")));
    return wrap;
  }
  const left = cards.filter((c) => !state.commDone[c.id]);
  wrap.append(el("p", { class: "sub" }, `残り ${left.length} / ${cards.length} 枚 ・ PC で作成 ${state.comm.created.replace("T", " ").slice(0, 16)}`));
  // 次にやる1枚を開いて出し、ほかは閉じて並べる
  cards.forEach((c) => wrap.append(viewCommCard(c, Boolean(left[0]) && c.id === left[0].id)));
  return wrap;
}
function tabBar() {
  const left = (state.comm?.cards ?? []).filter((c) => !state.commDone[c.id]).length;
  const tab = (name, label) => el("button", { class: "small" + (state.tab === name ? "" : " second"),
    onclick: async () => { state.tab = name; await kvSet("tab", name); render(); scrollTo(0, 0); } }, label);
  return el("div", { class: "tabs" }, tab("x", "X 投稿"), tab("comm", `コミュニティ${left ? `（${left}）` : ""}`));
}


function renderSyncButton() {
  const button = document.getElementById("sync");
  button.hidden = !state.key;
  button.disabled = state.syncing;
  button.textContent = state.syncing ? "受信中…" : "受信";
}

/* ---------- 本ポストの URL を PC へ返す ---------- */
function normalizePostUrl(text) {
  const match = text.trim().match(/^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/i);
  return match ? { handle: match[1], url: `https://x.com/${match[1]}/status/${match[2]}` } : null;
}
function toBase64(text) {
  let bin = "";
  for (const byte of new TextEncoder().encode(text)) bin += String.fromCharCode(byte);
  return btoa(bin);
}
async function putResult(id, entry) {
  const url = (window.__RESULTS_URL || RESULTS_URL) + id + ".json";
  const headers = { Authorization: `Bearer ${state.xToken}`, Accept: "application/vnd.github+json" };
  // kind: "reply" = リプライの URL (今の方式)。古いアプリが送った本ポストの URL には kind が無い
  const body = { message: "Add post URL", content: toBase64(JSON.stringify({ url: entry.url, main: entry.main, kind: entry.kind || "main" })) };
  const put = () => fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });
  let res = await put();
  if (res.status === 409 || res.status === 422) {  // 同じセットの URL を送り直すときは、今のファイルの情報が要る
    const current = await fetch(url, { headers, cache: "no-store" });
    if (current.ok) body.sha = (await current.json()).sha;
    res = await put();
  }
  if (!res.ok) throw new Error(res.status === 401 || res.status === 403 || res.status === 404
    ? "合鍵が使えません。PC の進行状況の画面で合鍵を作り直してください。" : `送信に失敗しました (${res.status})`);
}
async function flushUrls() {
  if (!state.xToken) return;
  const before = state.urlError;
  state.urlError = "";
  for (const [id, entry] of Object.entries(state.urls)) {
    if (entry.sent) continue;
    try {
      await putResult(id, entry);
      entry.sent = true;
      await kvSet("urls", state.urls);
    } catch (e) {
      state.urlError = e.message.includes("Failed to fetch") ? "インターネットにつながりません。つながったら自動で送ります。" : e.message;
      break;
    }
  }
  if (state.urlError !== before && state.handle && !state.editingId) render();
}
async function saveUrl(set, url) {
  // PC は元の本文で動画を探すので、スマホで本文を直していても元の本文を送る
  const raw = state.bundle.sets.find((s) => s.id === set.id);
  state.urls[set.id] = { url, main: raw.main, kind: "reply", sent: false };
  await kvSet("urls", state.urls);
  flushUrls();
}

/* ---------- 操作 ---------- */
async function setStep(set, step) {
  state.step[set.id] = step;
  await kvSet("step", state.step);
  render();
  scrollTo(0, 0);
}
async function markDone(set) {
  state.done[set.id] = new Date().toISOString();
  delete state.step[set.id];
  await kvSet("done", state.done);
  await kvSet("step", state.step);
  toast("完了しました");
  render();
  scrollTo(0, 0);
}
async function undoDone(set) {
  if (!confirm("このセットを「まだ」に戻しますか？\n\n戻すと、もう一度投稿の手順が始まります。")) return;
  delete state.done[set.id];
  await kvSet("done", state.done);
  render();
}
async function copyReply(set) {
  const text = replyText(set.reply, set.link);
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = el("textarea", { value: text });
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}
function saveImage(set, number) {
  const a = el("a", { href: imageUrl(set), download: `x-set${number}-${set.image.name}` });
  document.body.append(a);
  a.click();
  a.remove();
}

/* ---------- 画面 ---------- */
function stepBar(step) {
  const names = ["1 本ポスト", "2 リプライ準備", "3 リプライ"];
  return el("div", { class: "steps" }, ...names.map((name, i) =>
    el("span", { class: i + 1 === step ? "on" : i + 1 < step ? "ok" : "" }, (i + 1 < step ? "✓ " : "") + name)));
}

function viewStep1(set, number, total) {
  const url = "https://x.com/intent/post?text=" + encodeURIComponent(set.main);
  return el("section", { class: "card" },
    stepBar(1),
    el("h2", {}, `セット ${number} / ${total}：本ポスト`),
    editedTag(set),
    el("div", { class: "quote" }, set.main),
    el("a", { class: "btn", href: url, target: "_blank", rel: "noopener", id: "open-main" }, "X で本ポストを開く"),
    el("p", { class: "sub" }, "X が開いたら文章を確認して「ポスト」を押し、このアプリに戻ってください。"),
    el("button", {
      class: "second", id: "main-posted",
      onclick: () => setStep(set, 2),
    }, "ポストした → 次へ"),
    editButton(set));
}

// リプライ (アフィリエイトリンク入り) の URL を PC へ返す。YouTube の概要欄にはこの URL が入る。
function urlForm(set) {
  const saved = state.urls[set.id];
  const input = el("input", { id: "post-url", type: "url", autocapitalize: "off", autocomplete: "off",
    placeholder: "https://x.com/.../status/...", value: saved?.kind === "reply" ? saved.url : "" });
  const message = el("p", { class: "error", id: "post-url-error" });
  const next = async () => {
    const parsed = normalizePostUrl(input.value);
    if (!parsed) {
      message.textContent = "リプライの URL を貼り付けてください (https://x.com/.../status/数字)";
      return;
    }
    if (parsed.handle.toLowerCase() !== state.handle.toLowerCase() && parsed.handle !== "i") {
      message.textContent = `別のアカウント (@${parsed.handle}) の投稿です。自分のリプライの URL を貼り付けてください`;
      return;
    }
    // 同じ投稿かどうかは投稿番号で比べる (ID の大文字小文字や ?s=20 などの違いは無視)
    const statusId = (url) => url.match(/\/status\/(\d+)/)?.[1];
    const usedBy = Object.entries(state.urls).find(([id, e]) => id !== set.id && statusId(e.url) === statusId(parsed.url));
    if (usedBy) {
      message.textContent = "この URL はほかのセットで使ったものです。今回のリプライの URL をコピーし直してください";
      return;
    }
    await saveUrl(set, parsed.url);
    await markDone(set);
  };
  return el("div", {},
    el("p", { class: "sub" }, "返信したら、そのリプライの共有ボタンから「リンクをコピー」して、ここに貼り付けてください。本ポストではなくリプライのリンクです。YouTube の概要欄に入ります。"),
    input,
    el("button", {
      class: "second", id: "paste-url",
      onclick: async () => {
        try {
          input.value = await navigator.clipboard.readText();
          message.textContent = "";
        } catch {
          toast("貼り付けできませんでした。入力欄を長押しして貼り付けてください");
        }
      },
    }, "貼り付け"),
    message,
    el("button", { id: "finish", onclick: next }, "返信した → 完了"),
    el("button", { class: "second", id: "skip-url", onclick: () => markDone(set) }, "URL なしで完了"));
}

function viewStep2(set, number, total) {
  return el("section", { class: "card" },
    stepBar(2),
    el("h2", {}, `セット ${number} / ${total}：リプライの準備`),
    editedTag(set),
    el("img", { class: "preview", src: imageUrl(set), alt: "リプライに付ける画像" }),
    el("div", { class: "quote" }, replyText(set.reply, set.link)),
    el("button", {
      id: "prepare",
      onclick: async () => {
        // コピーは「押した直後」でないと許可されないので、先に行う
        const copied = await copyReply(set);
        if (!copied) {
          toast("コピーできませんでした。もう一度押してください");
          return;
        }
        saveImage(set, number);
        toast("文章とリンクをコピーし、画像を保存しました");
        await setStep(set, 3);
      },
    }, "画像を保存して、文章をコピー"),
    editButton(set),
    el("button", { class: "second", onclick: () => setStep(set, 1) }, "← 本ポストに戻る"));
}

function viewStep3(set, number, total) {
  return el("section", { class: "card" },
    stepBar(3),
    el("h2", {}, `セット ${number} / ${total}：リプライ`),
    el("a", { class: "btn", href: `https://x.com/${state.handle}`, target: "_blank", rel: "noopener", id: "open-profile" }, "X で自分のページを開く"),
    el("ol", {},
      el("li", {}, "次の本ポストを開く", el("div", { class: "quote" }, set.main)),
      el("li", {}, "「返信」を押し、入力欄を長押しして「貼り付け」"),
      el("li", {}, "写真のマークを押し、次の画像を選ぶ"),
    ),
    el("img", { class: "preview", src: imageUrl(set), alt: "選ぶ画像" }),
    el("div", { class: "notice" }, "返信先が上の本ポストになっているか確かめてから、「返信」を押してください。"),
    el("button", { class: "second", onclick: async () => {
      toast(await copyReply(set) ? "文章とリンクをコピーしました" : "コピーできませんでした");
    } }, "文章をもう一度コピー"),
    el("button", { class: "second", onclick: () => { saveImage(set, number); toast("画像をもう一度保存しました"); } }, "画像をもう一度保存"),
    state.xToken ? urlForm(set) : el("button", { id: "finish", onclick: () => markDone(set) }, "返信した → 完了"),
    el("button", { class: "second", onclick: () => setStep(set, 2) }, "← 準備に戻る"));
}

function editedTag(set) {
  return state.edits[set.id] ? el("p", { class: "tag edit" }, "スマホで編集済み") : null;
}
function editButton(set) {
  return el("button", {
    class: "second", id: "edit",
    onclick: () => {
      state.editingId = set.id;
      render();
      scrollTo(0, 0);
    },
  }, "内容を編集する");
}

function viewEditor(raw, number, total) {
  const current = effective(raw);
  const mainLocked = (state.step[raw.id] || 1) >= 2;
  const draftImage = { value: current.image };
  const close = () => {
    state.editingId = null;
    render();
    scrollTo(0, 0);
  };
  const field = (tag, id, value, props = {}) => el(tag, { id, value, spellcheck: false, ...props });
  const mainInput = field("textarea", "edit-main", current.main, { rows: 3, disabled: mainLocked });
  const replyInput = field("textarea", "edit-reply", current.reply, { rows: 3 });
  const linkInput = field("input", "edit-link", current.link, { type: "url", autocapitalize: "off", autocomplete: "off" });
  const mainCount = el("p", { class: "sub count" });
  const replyCount = el("p", { class: "sub count" });
  const errorList = el("ul", { class: "error", id: "edit-errors" });
  const preview = el("img", { class: "preview", id: "edit-preview", src: imageUrl(current), alt: "リプライに付ける画像" });
  const fileInput = el("input", { type: "file", accept: "image/jpeg,image/png,image/webp,image/gif", hidden: true, id: "edit-file" });
  let previewUrl = null;

  const updateCounts = () => {
    mainCount.textContent = `全角 ${zenkaku(xLength(mainInput.value.trim()))} / 140 文字相当`;
    replyCount.textContent = `#PR とリンク込みで全角 ${zenkaku(xLength(replyText(replyInput.value.trim(), linkInput.value.trim())))} / 140 文字相当`;
  };
  [mainInput, replyInput, linkInput].forEach((input) => input.addEventListener("input", updateCounts));
  updateCounts();

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) return;
    draftImage.value = { name: file.name, mime: file.type, data: await readFileAsBase64(file) };
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = URL.createObjectURL(file);
    preview.src = previewUrl;
  });

  const save = async () => {
    const draft = {
      main: mainLocked ? current.main : mainInput.value.trim(),
      reply: replyInput.value.trim(),
      link: linkInput.value.trim(),
      image: draftImage.value,
    };
    const errors = validateEdit(draft, raw);
    errorList.replaceChildren(...errors.map((message) => el("li", {}, message)));
    if (errors.length) {
      errorList.scrollIntoView({ block: "center" });
      return;
    }
    await saveEdit(raw, draft);
    toast("編集を保存しました");
    close();
  };

  return el("section", { class: "card" },
    el("h2", {}, `セット ${number} / ${total}：編集`),
    el("label", { htmlFor: "edit-main" }, "本文"), mainInput, mainCount,
    mainLocked ? el("p", { class: "sub" }, "本ポストは投稿済みなので、本文は変更できません。") : null,
    el("label", { htmlFor: "edit-reply" }, "リプライの文章"),
    el("p", { class: "sub" }, "投稿するときは文章の末尾に「 #PR」が自動で付き、次の行にリンクが入ります。"),
    replyInput,
    el("label", { htmlFor: "edit-link" }, "リンク"), linkInput, replyCount,
    el("label", {}, "リプライの画像"), preview, fileInput,
    el("button", { class: "second", id: "edit-pick", onclick: () => fileInput.click() }, "写真から選び直す"),
    errorList,
    el("button", { id: "edit-save", onclick: save }, "点検して保存"),
    el("button", { class: "second", id: "edit-cancel", onclick: close }, "保存せずに戻る"),
    state.edits[raw.id] ? el("button", {
      class: "second", id: "edit-reset",
      onclick: async () => {
        const original = { ...raw, main: mainLocked ? current.main : raw.main };
        if (!confirm("スマホでの編集をやめて、PC から届いた内容に戻しますか？")) return;
        await saveEdit(raw, original);
        toast("PC から届いた内容に戻しました");
        close();
      },
    }, mainLocked ? "リプライを PC の内容に戻す" : "PC の内容に戻す") : null);
}

function viewList(sets) {
  return el("section", { class: "card" },
    el("h2", {}, "セットの一覧"),
    ...sets.map((raw, i) => {
      const set = effective(raw);
      const done = Boolean(state.done[set.id]);
      return el("div", { class: "row" },
        el("span", { class: "t" }, `${i + 1}. ${set.main}`),
        done
          ? el("button", { class: "small second", onclick: () => undoDone(set) }, "済 ✓")
          : el("span", { class: "tag" }, "まだ"));
    }));
}

function viewHandle() {
  const input = el("input", { id: "handle", placeholder: "例: my_account", autocapitalize: "off", autocomplete: "off", spellcheck: false });
  const message = el("p", { class: "error" });
  return el("section", { class: "card" },
    el("h2", {}, "X の ID を教えてください"),
    el("p", { class: "sub" }, "リプライのときに自分のページを開くために使います。最初の 1 回だけです。"),
    input, message,
    el("button", {
      id: "save-handle",
      onclick: async () => {
        const handle = input.value.trim().replace(/^@/, "");
        if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) {
          message.textContent = "英数字と _ だけ、15 文字以内で入力してください。";
          return;
        }
        state.handle = handle;
        await kvSet("handle", handle);
        render();
      },
    }, "保存"));
}

function render() {
  const view = document.getElementById("view");
  const status = document.getElementById("status");
  view.replaceChildren();
  renderSyncButton();

  if (!state.key) {
    status.textContent = "";
    view.append(el("section", { class: "card" },
      el("h2", {}, "PC と接続してください"),
      el("ol", {},
        el("li", {}, "PC の X_Twitter フォルダで「スマホと接続」をダブルクリック"),
        el("li", {}, "表示された QR コードを、このスマホのカメラで読み取る"))));
    return;
  }
  if (!state.handle) {
    if (state.justConnected) view.append(el("div", { class: "notice" }, "接続しました。"));
    view.append(viewHandle());
    return;
  }

  view.append(tabBar());
  if (state.tab === "comm") {
    status.textContent = "";
    if (state.syncError) view.append(el("div", { class: "notice" }, state.syncError));
    view.append(viewCommunity());
    return;
  }

  const sets = state.bundle?.sets ?? [];
  const finished = sets.filter((s) => state.done[s.id]).length;
  status.textContent = state.bundle
    ? `${finished} / ${sets.length} セット完了 ・ PC で作成 ${state.bundle.created.replace("T", " ").slice(0, 16)}`
    : "";
  if (state.syncError) view.append(el("div", { class: "notice" }, state.syncError));
  if (state.urlError) view.append(el("div", { class: "notice", id: "url-error" }, state.urlError));

  if (!state.bundle) {
    view.append(el("section", { class: "card" },
      el("h2", {}, state.syncing ? "受信しています…" : "データを待っています"),
      el("p", { class: "sub" }, "PC で投稿データを用意して「スマホへ送る」をダブルクリックし、右上の「受信」を押してください。")));
    return;
  }

  const editingIndex = sets.findIndex((s) => s.id === state.editingId);
  if (editingIndex !== -1) {
    view.append(viewEditor(sets[editingIndex], editingIndex + 1, sets.length));
    return;
  }
  state.editingId = null;

  const index = sets.findIndex((s) => !state.done[s.id]);
  if (index === -1) {
    view.append(el("section", { class: "card" },
      el("h2", {}, "全部終わりました 🎉"),
      el("p", { class: "sub" }, "次の投稿は、PC で用意して「スマホへ送る」を押すと届きます。")));
  } else {
    const set = effective(sets[index]);
    const step = state.step[set.id] || 1;
    const screens = { 1: viewStep1, 2: viewStep2, 3: viewStep3 };
    view.append(screens[step](set, index + 1, sets.length));
  }
  view.append(viewList(sets));
}

/* ---------- 起動 ---------- */
async function readKeyFromLink() {
  const match = location.hash.match(/k=([A-Za-z0-9_-]{43})/);
  if (!match) return;
  state.key = match[1];
  state.justConnected = true;
  state.etag = "";
  await kvSet("key", state.key);
  await kvSet("etag", "");
  const token = location.hash.match(/[#&]t=([A-Za-z0-9_]+)/);
  if (token) {
    state.xToken = token[1];
    await kvSet("xToken", state.xToken);
  }
  // 鍵を履歴やアドレス欄に残さない
  history.replaceState(null, "", location.pathname);
}

async function init() {
  await loadState();
  await readKeyFromLink();
  window.addEventListener("hashchange", async () => {
    await readKeyFromLink();
    render();
    sync(false);
  });
  document.getElementById("sync").addEventListener("click", () => sync(true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") sync(false);
  });
  render();
  sync(false);
  if ("serviceWorker" in navigator && location.protocol === "https:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}
init();
