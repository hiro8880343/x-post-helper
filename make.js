"use strict";
// 作品の URL と、自分で用意した画像を PC へ送る画面（2027-01-02）。
// 置き場は非公開リポジトリの works ブランチ。PC の phone_make.py が受け取って下書きを作り、ようすを works/list.json に返す。
// 保存場所（IndexedDB）の合鍵は、投稿用の画面（app.js）と共用する
const API = window.__API || "https://api.github.com/repos/hiro8880343/x-post-results/contents/";
const BRANCH = "works";
const MAX_IMAGES = 8;
const MAX_SIDE = 2000;    // 送る前に縮める長辺。投稿の画像は 1080 なので、切り出しても足りる大きさ
const MAX_DAYS = 4;       // PC がスマホへカードを返すのは4日先まで（community.py の CARD_DAYS と同じ）

let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("x-helper", 1);   // app.js と同じ名前・同じ版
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

const $ = (id) => document.getElementById(id);
const pad = (n) => String(n).padStart(2, "0");
const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
function say(text, kind = "") {
  $("message").textContent = text;
  $("message").className = kind;
}
function node(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  return n;
}
function when(at) {
  const d = new Date(at);
  return `${d.getMonth() + 1}/${d.getDate()}（${"日月火水木金土"[d.getDay()]}）${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
// 共有の文ごと貼られても、URL だけを取り出す
function findUrl(text) {
  const m = text.match(/https?:\/\/[^\s"'<>「」（）]+/g) || [];
  return m.find((u) => /(^|\.)(dmm\.co\.jp|fanza\.co\.jp)$/.test(hostOf(u))) || "";
}
function hostOf(u) {
  try { return new URL(u).hostname; } catch { return ""; }
}

/* ---------- 画像 ---------- */
let pics = [];   // { blob, url }
async function shrink(file) {
  const img = await createImageBitmap(file, { imageOrientation: "from-image" });
  const k = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
  const canvas = Object.assign(document.createElement("canvas"), { width: Math.round(img.width * k), height: Math.round(img.height * k) });
  const g = canvas.getContext("2d");
  g.fillStyle = "#fff";
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(img, 0, 0, canvas.width, canvas.height);
  img.close();
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("画像を読めませんでした"))), "image/jpeg", 0.92));
}
function showPics() {
  $("pics").replaceChildren(...pics.map((p, i) => {
    const cell = node("div", "cell");
    const del = node("button", "", "×");
    del.type = "button";
    del.setAttribute("aria-label", `${i + 1}枚目を外す`);
    del.onclick = () => { URL.revokeObjectURL(p.url); pics.splice(i, 1); showPics(); };
    cell.append(Object.assign(new Image(), { src: p.url, alt: `${i + 1}枚目` }), node("span", "num", String(i + 1)), del);
    return cell;
  }));
  $("choose").textContent = pics.length ? "画像を足す" : "画像を選ぶ";
}
async function addFiles(files) {
  const bad = [];
  for (const f of files) {
    if (pics.length >= MAX_IMAGES) { say(`画像は ${MAX_IMAGES} 枚までです。`, "error"); break; }
    try {
      const blob = await shrink(f);
      pics.push({ blob, url: URL.createObjectURL(blob) });
    } catch { bad.push(f.name); }
  }
  if (bad.length) say(`読めない画像がありました: ${bad.join("、")}`, "error");
  showPics();
}

/* ---------- 送る ---------- */
function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result.slice(r.result.indexOf(",") + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
async function put(token, path, blob) {
  const url = `${API}works/${path}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const body = { message: "Add work order", branch: BRANCH, content: await toBase64(blob) };
  const send = () => fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });
  let res = await send();
  for (let i = 0; i < 3 && (res.status === 409 || res.status === 422); i++) {   // 送り直し、またはほぼ同時の書きこみ
    const now = await fetch(`${url}?ref=${BRANCH}`, { headers, cache: "no-store" });
    if (now.ok) body.sha = (await now.json()).sha;
    res = await send();
  }
  if (!res.ok) throw new Error([401, 403, 404].includes(res.status) ? `合鍵が使えません (${res.status})。PC の「スマホと接続」をやり直してください。` : `送れませんでした (${res.status})`);
}
let orderId = "";   // 送れなかったときに押し直しても、同じ番号で送る（二重に作らない）
async function send() {
  const url = findUrl($("url").value);
  const at = $("at").value;
  if (!url) return say("① FANZA の作品ページの URL を入れてください。", "error");
  if (/(^|\.)book\.dmm\.co\.jp$/.test(hostOf(url)) && !pics.length) return say("② ブックスの作品は、画像を選んでください。", "error");
  if (!at || new Date(at) < new Date()) return say("③ これから先の日時を入れてください。", "error");
  if (at.slice(0, 10) > $("at").max.slice(0, 10)) return say(`③ 日時は ${MAX_DAYS} 日先までにしてください。`, "error");
  $("send").disabled = true;
  try {
    const token = await kvGet("xToken");
    if (!token) throw new Error("PC とつながっていません。投稿ヘルパーの画面から開き直してください。");
    const now = new Date();
    orderId ||= `${local(now).replace(/\D/g, "")}${pad(now.getSeconds())}_${Math.random().toString(36).slice(2, 8)}`;
    const images = pics.map((p, i) => ({ name: `${pad(i + 1)}.jpg`, size: p.blob.size }));
    for (let i = 0; i < pics.length; i++) {
      say(`画像を送っています… ${i + 1} / ${pics.length}`);
      await put(token, `${orderId}/${images[i].name}`, pics[i].blob);
    }
    say("仕上げています…");
    // 最後に置く。PC は、これがあるものだけを「届き終わった」とみなす
    await put(token, `${orderId}/order.json`, new Blob([JSON.stringify({ id: orderId, url, at, images, sent: now.toISOString() })], { type: "application/json" }));
    await kvSet("makeSent", [{ id: orderId, url, at }, ...((await kvGet("makeSent")) || [])].slice(0, 10));
    orderId = "";
    pics.forEach((p) => URL.revokeObjectURL(p.url));
    pics = [];
    $("url").value = "";
    await kvSet("makeDraft", null);
    showPics();
    say("送りました ✓\nPC がついていれば、10分ほどで下書きができます。", "ok");
    await showList();
  } catch (e) {
    say(e.message.includes("Failed to fetch") ? "インターネットにつながりません。もう一度押してください。" : e.message, "error");
  } finally {
    $("send").disabled = false;
  }
}

/* ---------- 送ったもののようす ---------- */
async function showList() {
  const sent = (await kvGet("makeSent")) || [];
  let items = [], trouble = "";
  try {
    const token = await kvGet("xToken");
    const res = await fetch(`${API}works/list.json`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github.raw+json" }, cache: "no-store" });
    if (res.ok) items = (await res.json()).items || [];
    else if (res.status !== 404) trouble = `PC のようすを読めませんでした (${res.status})`;
  } catch { trouble = "PC のようすを読めませんでした。"; }
  const known = new Set(items.map((x) => x.id));
  const all = [...sent.filter((x) => !known.has(x.id)).map((x) => ({ ...x, status: "PC の受け取り待ち" })), ...items]
    .sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, 10);
  const rows = all.map((x) => {
    const row = node("div", "row");
    row.append(node("div", "state" + (x.status === "できた" ? " ok" : x.status === "作れなかった" ? " bad" : ""), x.status),
      node("div", "", x.title || x.url), node("div", "sub", `公開 ${when(x.at)}`));
    if (x.why) row.append(node("div", "sub", x.why));
    for (const w of x.warn || []) row.append(node("div", "warn", w));
    return row;
  });
  if (trouble) rows.unshift(node("p", "warn", trouble));
  $("list").replaceChildren(...(rows.length ? rows : [node("p", "sub", "まだありません。")]));
}

/* ---------- 起動 ---------- */
async function start() {
  const day = (n, h) => { const d = new Date(); d.setDate(d.getDate() + n); d.setHours(h, 0, 0, 0); return d; };
  $("at").min = local(new Date());
  $("at").max = `${local(day(MAX_DAYS, 0)).slice(0, 10)}T23:59`;
  // 画像を撮りに行って戻ったときに、画面が開き直されても URL と日時は残す
  const draft = (await kvGet("makeDraft")) || {};
  $("url").value = draft.url || "";
  $("at").value = draft.at && new Date(draft.at) > new Date() ? draft.at : local(day(1, 22));
  const keep = () => kvSet("makeDraft", { url: $("url").value, at: $("at").value });
  $("url").addEventListener("input", keep);
  $("at").addEventListener("input", keep);
  $("choose").onclick = () => $("files").click();
  $("files").onchange = async () => { const files = [...$("files").files]; $("files").value = ""; say(""); await addFiles(files); };
  $("paste").onclick = async () => {
    try {
      const url = findUrl(await navigator.clipboard.readText());
      if (!url) return say("コピーされた文に FANZA の URL がありません。", "error");
      $("url").value = url;
      say("");
      await keep();
    } catch { say("貼れませんでした。① の欄を長押しして貼ってください。", "error"); }
  };
  $("send").onclick = send;
  $("reload").onclick = showList;
  await showList();
}
start().catch((e) => say(`うまく動きませんでした: ${e.message}`, "error"));
