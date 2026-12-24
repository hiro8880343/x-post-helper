"use strict";
// X の「共有」から開く画面。投稿の URL と、直前に Download/X へ保存した画像を、非公開の置き場（inbox ブランチ）へ送る。
// 投稿用の画面（index.html・app.js）とは別のファイル。保存場所（IndexedDB）の合鍵だけ共用する（2026-12-24）
const INBOX = "https://api.github.com/repos/hiro8880343/x-post-results/contents/inbox/";
const BRANCH = "inbox";
const RECENT_MS = 10 * 60 * 1000;   // 共有の何分前までに保存した画像を送るか
const IMAGE = /\.(jpe?g|png|webp)$/i;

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
function show(title, message = "", detail = "") {
  $("title").textContent = title;
  $("message").textContent = message;
  $("detail").textContent = detail;
  $("go").hidden = true;
}
function button(label, action) {
  $("go").textContent = label;
  $("go").hidden = false;
  $("go").onclick = action;
}
function findPost(text) {
  const m = text.match(/https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/i);
  return m ? { handle: m[1], id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` } : null;
}
function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result.slice(r.result.indexOf(",") + 1));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}
async function put(token, path, blob) {
  const url = INBOX + path.split("/").map(encodeURIComponent).join("/");
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const body = { message: "Add shared image", branch: BRANCH, content: await toBase64(blob) };
  const send = () => fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });
  let res = await send();
  if (res.status === 409 || res.status === 422) {   // 同じ投稿をもう一度送ったとき
    const now = await fetch(`${url}?ref=${BRANCH}`, { headers, cache: "no-store" });
    if (now.ok) body.sha = (await now.json()).sha;
    res = await send();
  }
  if (!res.ok) throw new Error([401, 403, 404].includes(res.status) ? `合鍵が使えません (${res.status})` : `送れませんでした (${res.status})`);
}

let post = null;
let sharedAt = 0;

async function recentImages(dir, sent) {
  const found = [];
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind !== "file" || !IMAGE.test(name) || name.startsWith(".") || sent.includes(name)) continue;
    const file = await handle.getFile();
    const age = sharedAt - file.lastModified;
    if (file.size && age <= RECENT_MS && age > -60000) found.push(file);
  }
  return found.sort((a, b) => a.lastModified - b.lastModified);
}

async function send(dir) {
  try {
    show("画像を探しています…", `@${post.handle}`);
    const sent = (await kvGet("inboxSent")) || [];
    const files = await recentImages(dir, sent);
    if (!files.length) {
      show("新しい画像がありません", `@${post.handle}\n10分以内に保存した、まだ送っていない画像が見つかりませんでした。`, `見たフォルダ: ${dir.name}`);
      button("フォルダを選び直す", pick);
      return;
    }
    $("pics").replaceChildren(...files.map((f) => Object.assign(new Image(), { src: URL.createObjectURL(f) })));
    const token = await kvGet("xToken");
    if (!token) return show("PC とつながっていません", "PC の QR コードを読み取り直してください。");
    for (let i = 0; i < files.length; i++) {
      show(`送っています… ${i + 1} / ${files.length}`, `@${post.handle}`);
      await put(token, `${post.id}/${files[i].name}`, files[i]);
    }
    // 最後に置く。PC はこれがある投稿だけを「届き終わった」とみなす
    const info = { ...post, sharedAt: new Date(sharedAt).toISOString(),
      images: files.map((f) => ({ name: f.name, size: f.size, saved: new Date(f.lastModified).toISOString() })) };
    await put(token, `${post.id}/share_${sharedAt}.json`, new Blob([JSON.stringify(info)], { type: "application/json" }));
    await kvSet("inboxSent", [...sent, ...files.map((f) => f.name)].slice(-2000));
    show(`送りました ✓ ${files.length} 枚`, `@${post.handle}\nX に戻って大丈夫です。`);
  } catch (e) {
    show("送れませんでした", e.message.includes("Failed to fetch") ? "インターネットにつながりません。" : e.message, `${e.name}`);
    button("もう一度送る", () => send(dir));
  }
}

async function pick() {
  try {
    const dir = await window.showDirectoryPicker({ id: "xsave", mode: "read", startIn: "downloads" });
    await kvSet("inboxDir", dir);
    await send(dir);
  } catch (e) {
    show("フォルダを開けませんでした", e.name === "AbortError" ? "選ぶのをやめたか、このフォルダは選べませんでした。" : e.message, e.name);
    button("もう一度選ぶ", pick);
  }
}

async function start() {
  const q = new URLSearchParams(location.search);
  const text = ["text", "url", "title"].map((k) => q.get(k) || "").join("\n").trim();
  sharedAt = Date.now();
  history.replaceState(null, "", location.pathname);
  post = findPost(text);
  if (!post) return show("X の投稿が見つかりません", "X の投稿の「共有」から開いてください。", text ? `届いた文字: ${text}` : "");
  if (!window.showDirectoryPicker) return show("このスマホでは画像を読めません", `@${post.handle}`, "showDirectoryPicker がありません");
  const dir = await kvGet("inboxDir");
  if (!dir) {
    show("最初の1回だけ: フォルダを選ぶ", `@${post.handle} の投稿を受け取りました。\n下のボタンを押して、「Download」の中の「X」を選んでください。`);
    return button("フォルダを選ぶ", pick);
  }
  if ((await dir.queryPermission({ mode: "read" })) === "granted") return send(dir);
  show("画像を読む許可がいります", `@${post.handle}\n「毎回許可」が出たら、それを選んでください。`);
  button("許可する", async () => {
    if ((await dir.requestPermission({ mode: "read" })) === "granted") return send(dir);
    show("許可されませんでした", "もう一度、投稿を共有してください。");
  });
}
start().catch((e) => show("うまく動きませんでした", e.message, e.name));
