"use strict";
// ClipQueue UI. The state lives in the local server; this file renders it and sends edits.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const MIXED = Symbol("mixed");

let S = { rev: -1, items: [], templates: [], settings: {}, accounts: {}, log: [], active: {} };
let sel = new Set();
let anchor = null;          // for Shift selection
let filter = "all";
let edKey = null;
let creator = null;         // TikTok creator_info
let creatorError = "";
let creatorAt = 0;
let ytLists = null;         // YouTube playlists
let ytCats = [];
let editingTitle = null;
let dragIds = null;

// ---------- language ----------
const lang = () => (S.settings.lang === "ru" ? "ru" : "en");
function t(s, vars) {
  let out = (lang() === "ru" && window.RU && RU[s]) || s;
  if (vars) for (const [k, v] of Object.entries(vars)) out = out.split("{" + k + "}").join(v);
  return out;
}
// "3 videos" / "3 ролика"
function nVideos(n) {
  if (lang() === "ru") {
    const f = n % 10 === 1 && n % 100 !== 11 ? "ролик" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? "ролика" : "роликов";
    return n + " " + f;
  }
  return n + (n === 1 ? " video" : " videos");
}

const PRIV_TT = () => ({
  PUBLIC_TO_EVERYONE: t("Everyone"),
  MUTUAL_FOLLOW_FRIENDS: t("Friends"),
  FOLLOWER_OF_CREATOR: t("Followers"),
  SELF_ONLY: t("Only me"),
});
const PRIV_YT = () => ({ public: t("Public"), unlisted: t("Unlisted"), private: t("Private") });
const LANGS = () => [["", t("not set")], ["en", "English"], ["ru", "Русский"], ["bg", "Български"], ["uk", "Українська"], ["de", "Deutsch"], ["es", "Español"], ["fr", "Français"], ["ja", "日本語"]];
const SNAP_TT = ["enabled", "mode", "privacy", "disable_comment", "disable_duet", "disable_stitch", "commercial", "brand_organic", "brand_content", "is_aigc"];
const SNAP_YT = ["enabled", "privacy", "category_id", "made_for_kids", "synthetic", "notify", "embeddable", "playlist_id", "language", "shorts_tag"];
const MUSIC_URL = "https://www.tiktok.com/legal/page/global/music-usage-confirmation/en";
const BC_URL = "https://www.tiktok.com/legal/page/global/bc-policy/en";

// ---------- network ----------
async function api(path, body) {
  const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json", "X-ClipQueue": "1" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ("HTTP " + r.status));
  return j;
}

async function poll() {
  for (;;) {
    try {
      const j = await api("/api/state?rev=" + S.rev);
      if (!j.same) {
        const langBefore = lang();
        S = j;
        for (const id of [...sel]) if (!S.items.find(i => i.id === id)) sel.delete(id);
        if (lang() !== langBefore) { applyStatic(); edKey = null; }
        render();
        makePosters();
      }
    } catch (e) {
      $("#selInfo").textContent = t("No connection to RotmillsClipQueue");
      await sleep(2000);
    }
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function toast(text, kind = "", ms = 3500) {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.textContent = text;
  $("#toasts").appendChild(el);
  if (ms) setTimeout(() => el.remove(), ms);
  return el;
}

// ---------- formatting ----------
const pad = n => String(n).padStart(2, "0");
function fmtTime(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const wd = t("Sun Mon Tue Wed Thu Fri Sat").split(" ")[d.getDay()];
  return `${wd} ${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fmtDur(s) {
  if (s == null) return "";
  s = Math.round(s);
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
function fmtSize(b) {
  if (!b) return "";
  return b > 1 << 30 ? (b / (1 << 30)).toFixed(2) + " " + t("GB") : (b / (1 << 20)).toFixed(1) + " " + t("MB");
}
function toLocalInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const fromLocalInput = v => (v ? new Date(v).toISOString() : null);
const future = iso => iso && new Date(iso).getTime() > Date.now();
const isVertical = it => it.width && it.height && it.height > it.width;
const isShort = it => isVertical(it) && it.duration != null && it.duration <= 180.5;

function getPath(o, p) { return p.split(".").reduce((a, k) => (a == null ? a : a[k]), o); }
function mkPatch(p, v) {
  const out = {};
  const ks = p.split(".");
  let cur = out;
  ks.slice(0, -1).forEach(k => (cur = cur[k] = {}));
  cur[ks[ks.length - 1]] = v;
  return out;
}
function deepMerge(d, p) {
  for (const [k, v] of Object.entries(p)) {
    if (v && typeof v === "object" && !Array.isArray(v) && d[k] && typeof d[k] === "object") deepMerge(d[k], v);
    else d[k] = v;
  }
}

// ---------- selection ----------
const selItems = () => S.items.filter(i => sel.has(i.id));
const targetIds = () => (sel.size ? S.items.filter(i => sel.has(i.id)) : visibleItems()).map(i => i.id);

function common(path, list = selItems()) {
  if (!list.length) return undefined;
  const f = JSON.stringify(getPath(list[0], path) ?? null);
  for (const it of list) if (JSON.stringify(getPath(it, path) ?? null) !== f) return MIXED;
  return getPath(list[0], path);
}

async function patchSel(patch, ids = [...sel]) {
  for (const id of ids) {
    const it = S.items.find(i => i.id === id);
    if (it) {
      const p = JSON.parse(JSON.stringify(patch));
      if (p.tags_add) { for (const x of p.tags_add) if (!it.tags.some(y => y.toLowerCase() === x.toLowerCase())) it.tags.push(x); delete p.tags_add; }
      if (p.tags_remove) { const r = p.tags_remove.map(x => x.toLowerCase()); it.tags = it.tags.filter(x => !r.includes(x.toLowerCase())); delete p.tags_remove; }
      delete p.description_append; delete p.description_prepend;
      deepMerge(it, p);
    }
  }
  await api("/api/items/patch", { ids, patch });
}

// ---------- TikTok rules ----------
// Same checks as the server's tiktok.check_direct: what blocks a direct post.
function ttProblem(tt) {
  if (!tt.enabled || tt.mode === "draft") return "";
  if (!tt.privacy) return t("Choose who can view this TikTok post");
  if (tt.commercial && !tt.brand_organic && !tt.brand_content) return t("You need to indicate if your content promotes yourself, a third party, or both.");
  if (tt.commercial && tt.brand_content && tt.privacy === "SELF_ONLY") return t("Branded content visibility cannot be set to private.");
  return "";
}
function consentHtml(list) {
  const direct = list.filter(i => i.tiktok.enabled && i.tiktok.mode !== "draft");
  if (!direct.length) return "";
  const bc = direct.some(i => i.tiktok.commercial && i.tiktok.brand_content);
  const music = `<a href="${MUSIC_URL}" target="_blank" rel="noopener">${t("Music Usage Confirmation")}</a>`;
  if (bc) return t("By posting, you agree to TikTok's {bc} and {music}.", { bc: `<a href="${BC_URL}" target="_blank" rel="noopener">${t("Branded Content Policy")}</a>`, music });
  return t("By posting, you agree to TikTok's {music}.", { music });
}

// ---------- platform state ----------
function pState(it, p) {
  const d = it[p];
  if (!d.enabled) return { cls: "off", txt: t("off") };
  const when = p === "tiktok" ? d.schedule_at : d.publish_at;
  switch (d.status) {
    case "queued":
      if (p === "tiktok" && future(when)) return { cls: "sched", txt: "⏰ " + fmtTime(when) };
      if (p === "youtube" && future(when)) return { cls: "queued", txt: t("queued · goes live {time}", { time: fmtTime(when) }) };
      return { cls: "queued", txt: t("queued") };
    case "uploading": return { cls: "uploading", txt: t("uploading {n}%", { n: Math.round(d.progress) }), bar: d.progress };
    case "processing": return { cls: "processing", txt: t("processing…"), bar: 100 };
    case "done":
      if (p === "tiktok") return { cls: "done", txt: d.mode === "draft" ? t("✓ in TikTok inbox") : t("✓ posted") };
      if (future(when)) return { cls: "done", txt: t("✓ uploaded, goes live {time}", { time: fmtTime(when) }) };
      return { cls: "done", txt: "✓ " + (PRIV_YT()[d.privacy] || t("uploaded")).toLowerCase() };
    case "failed": return { cls: "failed", txt: t("error") };
    case "paused": return { cls: "paused", txt: t("paused") };
  }
  if (when) return { cls: "", txt: t("not queued · {time}", { time: fmtTime(when) }) };
  if (p === "tiktok") {
    if (d.mode === "draft") return { cls: "", txt: t("draft · not sent") };
    return { cls: "", txt: d.privacy ? t("{privacy} · not sent", { privacy: PRIV_TT()[d.privacy].toLowerCase() }) : t("privacy not chosen") };
  }
  return { cls: "", txt: t("{privacy} · not uploaded", { privacy: (PRIV_YT()[d.privacy] || "").toLowerCase() }) };
}

function bucket(it) {
  const ps = ["tiktok", "youtube"].filter(p => it[p].enabled).map(p => it[p].status);
  if (ps.includes("failed") || ps.includes("paused")) return "err";
  if (ps.some(s => ["queued", "uploading", "processing"].includes(s))) return "queue";
  if (ps.length && ps.every(s => s === "done")) return "done";
  return "draft";
}
const TABS = () => [["all", t("All")], ["draft", t("New")], ["queue", t("Queue")], ["done", t("Done")], ["err", t("Errors")]];
const visibleItems = () => (filter === "all" ? S.items : S.items.filter(i => bucket(i) === filter));

function warnings(it) {
  const w = [];
  const tt = it.tiktok;
  if (tt.enabled) {
    const mx = creator && creator.max_video_post_duration_sec;
    if (mx && it.duration > mx + 0.5) w.push(t("TikTok: this account can post videos up to {n} s", { n: mx }));
    else if (it.duration > 600) w.push(t("TikTok: longer than 10 minutes"));
    if (it.width && !isVertical(it)) w.push(t("TikTok: the video is not vertical"));
    if (ttCaption(it).length > 2200) w.push(t("TikTok: caption is longer than 2200"));
    const pr = ttProblem(tt);
    if (pr) w.push("TikTok: " + pr);
  }
  if (it.youtube.enabled) {
    if ((it.youtube.title || it.title || "").length > 100) w.push(t("YouTube: title is longer than 100"));
    if (ytDesc(it).length > 5000) w.push(t("YouTube: description is longer than 5000"));
    if (tagsLen(it.tags) > 500) w.push(t("YouTube: tags are longer than 500 characters"));
    if (it.youtube.publish_at && it.youtube.privacy !== "public") w.push(t("YouTube: a scheduled video becomes public at that time; unlisted scheduling is not supported"));
  }
  return w;
}
const tagsLen = tags => tags.reduce((a, x, i) => a + x.length + (x.includes(" ") ? 2 : 0) + (i ? 1 : 0), 0);
const hashLine = tags => tags.map(x => "#" + x.replace(/^#/, "").replace(/\s+/g, "")).join(" ");
function ttCaption(it) {
  if (it.tiktok.caption != null) return it.tiktok.caption;
  const s = S.settings, parts = [];
  if (s.tiktok_caption_title !== false && it.title) parts.push(it.title.trim());
  if (s.tiktok_caption_description !== false && it.description) parts.push(it.description.trim());
  if (s.tiktok_caption_tags !== false && it.tags.length) parts.push(hashLine(it.tags));
  return parts.filter(Boolean).join("\n\n");
}
function ytDesc(it) {
  let d = it.description || "";
  const tags = (it.youtube.shorts_tag && !it.tags.some(x => x.toLowerCase() === "shorts") ? ["Shorts"] : []).concat(it.tags);
  if (S.settings.youtube_hashtags_in_description !== false && tags.length) d = (d.trimEnd() + "\n\n" + hashLine(tags)).trim();
  return d;
}

// ---------- rendering ----------
function applyStatic() {
  document.documentElement.lang = lang();
  document.documentElement.style.setProperty("--mixed-label", JSON.stringify(" (" + t("on some") + ")"));
  $$("[data-t]").forEach(el => (el.textContent = t(el.dataset.t)));
  $$("[data-t-title]").forEach(el => (el.title = t(el.dataset.tTitle)));
}

function render() {
  renderAccounts();
  renderTabs();
  renderList();
  renderEditor();
  renderLog();
}

function renderAccounts() {
  for (const [p, el] of [["tiktok", $("#accTT")], ["youtube", $("#accYT")]]) {
    const a = S.accounts[p];
    el.classList.toggle("off", !a);
    el.classList.toggle("bad", !!(a && a.broken));
    const label = p === "tiktok" ? "TikTok" : "YouTube";
    $(".nm", el).textContent = a ? (a.name || label) : label;
    $(".st", el).textContent = a ? (a.broken ? t("sign-in expired") : t("{p} connected", { p: label })) : t("connect");
    $(".ico", el).innerHTML = a && a.avatar ? `<img src="${esc(a.avatar)}" referrerpolicy="no-referrer" alt="">` : (p === "tiktok" ? "TT" : "▶");
  }
}

function renderTabs() {
  const cnt = { all: S.items.length, draft: 0, queue: 0, done: 0, err: 0 };
  S.items.forEach(i => cnt[bucket(i)]++);
  $("#tabs").innerHTML = TABS().map(([k, n]) => `<button data-f="${k}" class="${filter === k ? "on" : ""}">${n}<b>${cnt[k] || ""}</b></button>`).join("");
  const vis = visibleItems();
  $("#selInfo").textContent = sel.size ? t("{n} selected", { n: sel.size }) : vis.length ? nVideos(vis.length) : "";
  const all = $("#selAll");
  all.checked = vis.length > 0 && vis.every(i => sel.has(i.id));
  all.indeterminate = !all.checked && vis.some(i => sel.has(i.id));
}

function rowHtml(it, idx) {
  const pills = ["tiktok", "youtube"].map(p => {
    const s = pState(it, p);
    return `<div class="pill ${p === "tiktok" ? "tt" : "yt"} ${s.cls}" title="${esc(it[p].error || it[p].warning || "")}">
      ${s.bar != null ? `<div class="bar" style="width:${s.bar}%"></div>` : ""}
      <div class="pi">${p === "tiktok" ? "T" : "▶"}</div><span>${esc(s.txt)}</span></div>`;
  }).join("");
  const w = warnings(it);
  const poster = it.poster ? `background-image:url(/poster/${it.id}.jpg?${it.added})` : "";
  const res = it.width ? `${it.width}×${it.height}` : "";
  const title = editingTitle === it.id ? `<input id="titleEdit" value="${esc(it.title)}">` : esc(it.title || it.file_name);
  return `<div class="row ${sel.has(it.id) ? "sel" : ""}" data-id="${it.id}" draggable="true">
    <div class="handle" title="${t("Drag to reorder")}">⋮⋮</div>
    <input type="checkbox" ${sel.has(it.id) ? "checked" : ""} data-ck aria-label="${t("Select")}">
    <div class="num">${idx + 1}</div>
    <div class="thumb" style="${poster}">${it.duration != null ? `<span class="dur">${fmtDur(it.duration)}</span>` : ""}</div>
    <div class="meta">
      <div class="title" data-title>${title}</div>
      <div class="sub">
        ${isShort(it) ? `<span class="badge short">Shorts</span>` : it.width && !isVertical(it) ? `<span class="badge">${t("horiz.")}</span>` : ""}
        ${w.length ? `<span class="badge warn" title="${esc(w.join("\n"))}">⚠ ${w.length}</span>` : ""}
        <span>${esc(it.file_name)}</span><span>${res}</span><span>${fmtSize(it.size)}</span>
        ${it.tags.length ? `<span class="tg">${esc(hashLine(it.tags.slice(0, 5)))}${it.tags.length > 5 ? " …" : ""}</span>` : ""}
      </div>
    </div>
    <div class="plats">${pills}</div>
  </div>`;
}

function renderList() {
  const list = $("#list");
  if (dragIds) return;
  if (editingTitle && document.activeElement && document.activeElement.id === "titleEdit") return;
  const vis = visibleItems();
  if (!S.items.length) {
    list.innerHTML = `<div class="empty"><h2>${t("Drop videos here")}</h2>
      ${t("Or add files with the button: they stay where they are and are not copied. Dropping files from Explorer copies them into the RotmillsClipQueue folder.")}
      <div class="btns"><button class="btn primary" data-act="addFiles">${t("+ Files")}</button><button class="btn" data-act="addFolder">${t("+ Folder")}</button></div></div>`;
    return;
  }
  if (!vis.length) { list.innerHTML = `<div class="empty">${t("Nothing here")}</div>`; return; }
  const scroll = list.scrollTop;
  list.innerHTML = vis.map(it => rowHtml(it, S.items.indexOf(it))).join("");
  list.scrollTop = scroll;
  const te = $("#titleEdit");
  if (te) { te.focus(); te.select(); }
}

function renderLog() {
  $("#logBody").innerHTML = S.log.slice().reverse().map(l => {
    const d = new Date(l.t * 1000);
    return `<div class="le ${l.level}"><time>${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}</time><span>${esc(l.text)}</span></div>`;
  }).join("") || `<div class="hint" style="padding:10px 0">${t("Nothing yet")}</div>`;
}

// ---------- editor ----------
function renderEditor() {
  const list = selItems();
  const key = list.map(i => i.id).join(",");
  if (key !== edKey) {
    edKey = key;
    buildEditor(list);
    if (list.length && S.accounts.tiktok && Date.now() - creatorAt > 30000) loadCreator();
  }
  refreshEditor(list);
}

const seg = (path, opts) => `<div class="seg" data-seg="${path}">${opts.map(([v, n]) => `<button data-v="${esc(v)}">${esc(n)}</button>`).join("")}</div>`;
const check = (path, text, note) => `<label class="check" data-checkwrap="${path}"><input type="checkbox" data-check="${path}"><span>${text}${note ? `<small class="cnote">${note}</small>` : ""}</span></label>`;
const sw = path => `<label class="switch" data-swwrap="${path}"><input type="checkbox" data-switch="${path}"><span></span></label>`;

function buildEditor(list) {
  const ed = $("#ed");
  if (!list.length) {
    ed.innerHTML = `<div class="none">${t("Select a video in the list.")}<br><br>
      <span class="hint">${t("Ctrl and Shift select several videos to change their description, tags and settings at once.")}<br>
      ${t("Reorder by dragging ⋮⋮ or with Alt+↑/↓.")}</span></div>`;
    return;
  }
  const one = list.length === 1;
  const it = list[0];
  const P = PRIV_TT();
  const ttPriv = creator && creator.privacy_level_options ? creator.privacy_level_options : Object.keys(P);
  ed.innerHTML = `
    ${one ? `<h3>${esc(it.file_name)}</h3>
      <div class="hint">${[fmtDur(it.duration), it.width ? it.width + "×" + it.height : "", it.fps ? it.fps + " fps" : "", fmtSize(it.size), isShort(it) ? t("a Short on YouTube") : ""].filter(Boolean).join(" · ")}
        · <a href="#" data-act="reveal">${t("show in folder")}</a></div>
      <div class="player"><video id="vid" src="/media/${it.id}" controls preload="metadata"></video></div>
      <div class="frame-btns">
        <button class="btn small" data-act="ttCover">${t("Use this frame as TikTok cover")}</button>
        <button class="btn small" data-act="ytThumb">${t("Use this frame as YouTube thumbnail")}</button>
        <button class="btn small ghost" data-act="ytThumbFile">${t("Image from disk…")}</button>
      </div>
      <div class="field"><label>${t("Title")} <span class="cnt" id="cTitle"></span></label><input type="text" id="fTitle" data-bind="title"></div>`
      : `<h3>${t("{n} selected", { n: nVideos(list.length) })}</h3>
      <div class="hint">${t("Changes apply to all selected videos. A field marked 'mixed' stays as it is until you change it.")}</div>
      <div class="frame-btns" style="margin-top:10px"><button class="btn small" data-act="rename">${t("Rename by pattern…")}</button>
      <button class="btn small" data-act="schedule">${t("Schedule…")}</button><button class="btn small" data-act="applyTpl">${t("Apply template…")}</button></div>`}
    <div class="field"><label>${t("Description")} <span class="cnt" id="cDesc"></span></label><textarea id="fDesc" data-bind="description" rows="5"></textarea>
      ${one ? "" : `<div class="copy" style="margin-top:6px"><input type="text" id="descAdd" placeholder="${t("Add text to all selected…")}"><button class="btn small" data-act="descEnd">${t("At the end")}</button><button class="btn small" data-act="descStart">${t("At the start")}</button></div>`}
    </div>
    <div class="field"><label>${t("Tags")} <span class="cnt" id="cTags"></span></label><div class="chips" id="tags"></div>
      <div class="note">${t("Enter or comma adds a tag. You can paste several at once: #game #indie #devlog")}</div></div>
    <div class="frame-btns">${one ? `<button class="btn small ghost" data-act="applyTpl">${t("Apply template…")}</button>` : ""}<button class="btn small ghost" data-act="saveTpl">${one ? t("Save as template") : t("Save shared values as template")}</button></div>
    <div id="wbox"></div>

    <div class="sect tt" id="sectTT">
      <div class="hd"><div class="pi">T</div><b>TikTok</b>${sw("tiktok.enabled")}</div>
      <div class="bd">
        <div class="creator" id="ttCreator"></div>
        <div class="field"><div class="lbl">${t("How to send")}</div>${seg("tiktok.mode", [["direct", t("Post to profile")], ["draft", t("Send to TikTok drafts")]])}
          <div class="note" id="ttModeNote"></div></div>
        ${one ? `<div class="field"><label>${t("Caption")} <span class="cnt" id="cCap"></span></label>
          <textarea id="ttCap" rows="4"></textarea>
          <div class="note" id="ttCapNote"></div></div>` : ""}
        <div id="ttDirect">
          <div class="field"><div class="lbl">${t("Who can view this video")}</div>
            <select id="ttPriv" data-bind="tiktok.privacy"><option value="" disabled>${t("Select…")}</option>${ttPriv.map(v => `<option value="${v}">${P[v] || v}</option>`).join("")}</select>
            ${creator ? "" : `<div class="note">${t("The list is updated from TikTok after you connect your account.")}</div>`}</div>
          <div class="field"><div class="lbl">${t("Allow users to")}</div>
            <div class="grid3">${check("!tiktok.disable_comment", t("Comment"))}${check("!tiktok.disable_duet", t("Duet"))}${check("!tiktok.disable_stitch", t("Stitch"))}</div></div>
          <div class="field disclose">
            <div class="lbl-row"><div><b>${t("Disclose video content")}</b><div class="note">${t("Turn on to disclose that this video promotes goods or services in exchange for something of value. Your video could promote yourself, a third party, or both.")}</div></div>${sw("tiktok.commercial")}</div>
            <div id="ttBrand">
              ${check("tiktok.brand_organic", t("Your brand"), t("You are promoting yourself or your own business. This video will be classified as Brand Organic."))}
              ${check("tiktok.brand_content", t("Branded content"), t("You are promoting another brand or a third party. This video will be classified as Branded Content."))}
              <div class="note" id="ttBrandNote"></div>
            </div>
          </div>
          ${check("tiktok.is_aigc", t("AI-generated content"), t("Adds TikTok's AI-generated label."))}
        </div>
        <div class="field"><label>${t("Post at")} <a href="#" data-act="ttClearTime">${t("clear time")}</a></label><input type="datetime-local" id="ttWhen" data-dt="tiktok.schedule_at">
          <div class="note">${t("TikTok has no scheduling in its API: RotmillsClipQueue posts at this time itself. If it was closed then, the post goes out on the next start. Without a time, videos go one after another.")}</div></div>
        ${one ? `<div class="note" id="ttCover"></div>` : ""}
        <div id="ttStatus"></div>
      </div>
    </div>

    <div class="sect yt" id="sectYT">
      <div class="hd"><div class="pi">▶</div><b>YouTube</b>${sw("youtube.enabled")}</div>
      <div class="bd">
        ${one ? `<div class="field"><label>${t("YouTube title")} <span class="cnt" id="cYTitle"></span></label><input type="text" id="ytTitle" data-bind="youtube.title" placeholder="${t("same as Title")}"></div>` : ""}
        <div class="field"><div class="lbl">${t("Visibility")}</div>${seg("youtube.privacy", [["public", t("Public")], ["unlisted", t("Unlisted")], ["private", t("Private")]])}</div>
        <div class="field"><label>${t("Goes live at")} <a href="#" data-act="ytClearTime">${t("clear time")}</a></label><input type="datetime-local" id="ytWhen" data-dt="youtube.publish_at">
          <div class="note">${t("The video is uploaded right away as private, and YouTube makes it public at this time.")}</div></div>
        <div class="grid2">
          <div class="field"><div class="lbl">${t("Category")}</div><select data-bind="youtube.category_id">${(ytCats.length ? ytCats : [["20", "Gaming"]]).map(([v, n]) => `<option value="${v}">${esc(t(n))}</option>`).join("")}</select></div>
          <div class="field"><div class="lbl">${t("Video language")}</div><select data-bind="youtube.language">${LANGS().map(([v, n]) => `<option value="${v}">${n}</option>`).join("")}</select></div>
        </div>
        <div class="field"><div class="lbl">${t("Made for kids?")}</div>${seg("youtube.made_for_kids", [[false, t("No, not made for kids")], [true, t("Yes, made for kids")]])}</div>
        <div class="field"><label>${t("Playlist")} <a href="#" data-act="ytLists">${t("refresh")}</a></label><select data-bind="youtube.playlist_id"><option value="">${t("no playlist")}</option>${(ytLists || []).map(p => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join("")}</select></div>
        <div class="grid2">${check("youtube.notify", t("Notify subscribers"))}${check("youtube.embeddable", t("Allow embedding"))}${check("youtube.shorts_tag", t("Add #Shorts"))}${check("youtube.synthetic", t("Altered or synthetic content"))}</div>
        ${one ? `<div class="field" id="ytThumbBox"></div>` : ""}
        <div id="ytStatus"></div>
      </div>
    </div>
    <div class="actions" id="edActions"></div>`;
  bindEditor();
}

function bindEditor() {
  const ed = $("#ed");
  const ids = [...sel]; // this editor only ever changes these videos
  const timers = {};
  const after = () => { refreshEditor(selItems()); renderList(); };
  $$("[data-bind]", ed).forEach(el => {
    const path = el.dataset.bind;
    const send = () => {
      clearTimeout(timers[path]);
      delete el.dataset.dirty;
      let v = el.value;
      if (path === "youtube.title" && v === "") v = null;
      patchSel(mkPatch(path, v), ids).catch(e => toast(e.message, "error"));
      el.classList.remove("mixed");
      after();
    };
    if (el.tagName === "SELECT") el.addEventListener("change", send);
    else {
      el.addEventListener("input", () => { el.dataset.dirty = "1"; clearTimeout(timers[path]); timers[path] = setTimeout(send, 350); updateCounters(); });
      el.addEventListener("blur", () => { if (el.dataset.dirty) send(); });
    }
  });
  const cap = $("#ttCap");
  if (cap) {
    // typing makes the caption custom; "rebuild" goes back to title + description + tags
    const sendCap = () => { delete cap.dataset.dirty; patchSel({ tiktok: { caption: cap.value } }, ids); after(); };
    cap.addEventListener("input", () => { cap.dataset.dirty = "1"; clearTimeout(timers.cap); timers.cap = setTimeout(sendCap, 350); updateCounters(); });
    cap.addEventListener("blur", () => { if (cap.dataset.dirty) { clearTimeout(timers.cap); sendCap(); } });
  }
  $$("[data-check]", ed).forEach(el => el.addEventListener("change", () => {
    let path = el.dataset.check, v = el.checked;
    if (path[0] === "!") { path = path.slice(1); v = !v; }
    const patch = mkPatch(path, v);
    // a private post can't be branded content, so turning it on clears "Only me"
    if (path === "tiktok.brand_content" && v) {
      const priv = common("tiktok.privacy");
      if (priv === "SELF_ONLY") { patch.tiktok.privacy = ""; toast(t("Branded content visibility cannot be set to private."), "", 4000); }
    }
    patchSel(patch, ids);
    after();
  }));
  $$("[data-switch]", ed).forEach(el => el.addEventListener("change", () => {
    const patch = mkPatch(el.dataset.switch, el.checked);
    if (el.dataset.switch === "tiktok.commercial" && !el.checked) { patch.tiktok.brand_organic = false; patch.tiktok.brand_content = false; }
    patchSel(patch, ids);
    after();
  }));
  $$("[data-seg]", ed).forEach(el => el.addEventListener("click", e => {
    const b = e.target.closest("button");
    if (!b) return;
    let v = b.dataset.v;
    if (v === "true") v = true; else if (v === "false") v = false;
    patchSel(mkPatch(el.dataset.seg, v), ids);
    after();
  }));
  $$("[data-dt]", ed).forEach(el => el.addEventListener("change", () => {
    patchSel(mkPatch(el.dataset.dt, fromLocalInput(el.value)), ids);
    after();
  }));
  const vid = $("#vid");
  if (vid) vid.addEventListener("loadedmetadata", () => { const it = selItems()[0]; if (it && it.tiktok.cover_ms != null) vid.currentTime = it.tiktok.cover_ms / 1000; }, { once: true });
  bindTags(ids);
}

function setVal(el, v) {
  if (document.activeElement === el || el.dataset.dirty) return;
  if (v === MIXED) {
    if (el.tagName === "SELECT") {
      if (!$("option[data-mixed]", el)) el.insertAdjacentHTML("afterbegin", `<option data-mixed value="__mixed" disabled>${t("mixed")}</option>`);
      el.value = "__mixed";
    } else { el.value = ""; el.placeholder = t("mixed: typing replaces it for all"); }
    el.classList.add("mixed");
    return;
  }
  el.classList.remove("mixed");
  const m = el.tagName === "SELECT" && $("option[data-mixed]", el);
  if (m) m.remove();
  el.value = v ?? "";
  if (el.tagName === "SELECT" && v && el.value !== String(v)) {
    el.insertAdjacentHTML("beforeend", `<option value="${esc(v)}">${esc(v)}</option>`);
    el.value = v;
  }
}

function refreshEditor(list) {
  if (!list.length) return;
  const ed = $("#ed");
  const one = list.length === 1;
  const it = list[0];
  $$("[data-bind]", ed).forEach(el => setVal(el, common(el.dataset.bind, list)));
  $$("[data-check]", ed).forEach(el => {
    let path = el.dataset.check;
    const inv = path[0] === "!";
    if (inv) path = path.slice(1);
    const v = common(path, list);
    el.indeterminate = v === MIXED;
    el.checked = v === MIXED ? false : inv ? !v : !!v;
    el.closest(".check").classList.toggle("mixed", v === MIXED);
  });
  $$("[data-switch]", ed).forEach(el => {
    const v = common(el.dataset.switch, list);
    el.checked = v === true;
    el.closest(".switch").classList.toggle("mixed", v === MIXED);
  });
  $$("[data-seg]", ed).forEach(el => {
    const v = common(el.dataset.seg, list);
    el.classList.toggle("mixed", v === MIXED);
    $$("button", el).forEach(b => b.classList.toggle("on", v !== MIXED && String(v) === b.dataset.v));
  });
  $$("[data-dt]", ed).forEach(el => {
    if (document.activeElement === el) return;
    const v = common(el.dataset.dt, list);
    el.value = v === MIXED ? "" : toLocalInput(v);
    el.classList.toggle("mixed", v === MIXED);
    el.title = v === MIXED ? t("the videos have different times") : "";
  });
  const tt = common("tiktok.enabled", list), yt = common("youtube.enabled", list);
  $("#sectTT").classList.toggle("disabled", tt === false);
  $("#sectYT").classList.toggle("disabled", yt === false);

  // TikTok: whose account, what TikTok allows
  const acc = S.accounts.tiktok;
  const cr = $("#ttCreator");
  if (!acc) cr.innerHTML = `<div class="note warn">${t("TikTok is not connected.")} <a href="#" data-act="connectTT">${t("Connect")}</a></div>`;
  else if (creatorError) cr.innerHTML = `<div class="warnbox">${esc(creatorError)}</div>`;
  else {
    const name = (creator && creator.creator_nickname) || acc.name || "";
    const user = (creator && creator.creator_username) || acc.username || "";
    const av = (creator && creator.creator_avatar_url) || acc.avatar;
    cr.innerHTML = `${av ? `<img src="${esc(av)}" referrerpolicy="no-referrer" alt="">` : ""}<div><div class="cl">${t("Posting to")}</div><b>${esc(name)}</b>${user ? ` <span class="hint">@${esc(user)}</span>` : ""}</div>`;
  }
  const mode = common("tiktok.mode", list);
  $("#ttDirect").style.display = mode === "draft" ? "none" : "";
  $("#ttModeNote").textContent = mode === "draft"
    ? t("The video arrives as a notification in the TikTok app, where you add sounds, choose privacy and post it yourself. TikTok allows 5 unfinished drafts per 24 hours.")
    : t("The video is posted to your profile with the settings below.");
  const P = PRIV_TT();
  const bc = common("tiktok.brand_content", list), bo = common("tiktok.brand_organic", list), com = common("tiktok.commercial", list);
  const priv = common("tiktok.privacy", list);
  // "Only me" is not allowed for branded content; branded content is not allowed for "Only me"
  const privSel = $("#ttPriv");
  const only = $("option[value=SELF_ONLY]", privSel);
  if (only) {
    only.disabled = bc === true;
    only.title = bc === true ? t("Branded content visibility cannot be set to private.") : "";
    only.textContent = P.SELF_ONLY + (bc === true ? " - " + t("not available for branded content") : "");
  }
  const bcBox = $("[data-check='tiktok.brand_content']");
  bcBox.disabled = priv === "SELF_ONLY";
  bcBox.closest(".check").classList.toggle("dis", priv === "SELF_ONLY");
  bcBox.closest(".check").title = priv === "SELF_ONLY" ? t("Branded content visibility cannot be set to private.") : "";
  // interactions turned off in the creator's TikTok settings are greyed out
  for (const [k, f] of [["comment_disabled", "disable_comment"], ["duet_disabled", "disable_duet"], ["stitch_disabled", "disable_stitch"]]) {
    const box = $(`[data-check='!tiktok.${f}']`);
    const off = !!(creator && creator[k]);
    box.disabled = off;
    if (off) box.checked = false;
    box.closest(".check").classList.toggle("dis", off);
    box.closest(".check").title = off ? t("Turned off in your TikTok privacy settings") : "";
  }
  $("#ttBrand").style.display = com === true ? "" : com === MIXED ? "" : "none";
  let bnote = "";
  if (com === true && bc === true) bnote = t("Your photo/video will be labeled as 'Paid partnership'");
  else if (com === true && bo === true) bnote = t("Your photo/video will be labeled as 'Promotional content'");
  else if (com === true) bnote = `<span class="warn">${t("You need to indicate if your content promotes yourself, a third party, or both.")}</span>`;
  $("#ttBrandNote").innerHTML = bnote;

  if (one) {
    const cap = $("#ttCap");
    if (document.activeElement !== cap && !cap.dataset.dirty) cap.value = ttCaption(it);
    $("#ttCapNote").innerHTML = it.tiktok.caption != null
      ? `${t("Custom caption.")} <a href="#" data-act="ttCapReset">${t("Rebuild from title, description and tags")}</a>`
      : t("Built from the title, description and tags. Edit it to make a custom caption.");
    $("#ttCover").innerHTML = it.tiktok.cover_ms != null
      ? `${t("TikTok cover: frame at {s} s", { s: (it.tiktok.cover_ms / 1000).toFixed(2) })} · <a href="#" data-act="ttCoverClear">${t("first frame")}</a>` : t("TikTok cover: first frame");
    const tb = $("#ytThumbBox");
    tb.innerHTML = it.youtube.thumb
      ? `<div class="lbl">${t("YouTube thumbnail")} <a href="#" data-act="ytThumbClear">${t("remove")}</a></div><img class="thumbprev" src="/thumb/${it.id}.jpg?${it.youtube.thumb_v || 0}" alt="">
         ${isShort(it) ? `<div class="note warn">${t("Shorts use YouTube's own cover in the Shorts feed; this thumbnail is for the regular view.")}</div>` : ""}`
      : `<div class="note">${t("Custom thumbnail: use the button under the player. The channel needs a verified phone number.")}</div>`;
  }
  const w = [...new Set(list.flatMap(warnings))];
  $("#wbox").innerHTML = w.length ? `<div class="warnbox">${w.map(esc).join("<br>")}</div>` : "";
  renderTagsChips(list);
  updateCounters();
  $("#ttStatus").innerHTML = statusBlock(list, "tiktok");
  $("#ytStatus").innerHTML = statusBlock(list, "youtube");
  $("#edActions").innerHTML = actionButtons(list);
}

function statusBlock(list, p) {
  if (list.length > 1) {
    const c = {};
    list.forEach(i => { const s = pState(i, p); const k = s.cls || "idle"; c[k] = (c[k] || 0) + 1; });
    const names = { off: t("off"), idle: t("not sent"), queued: t("queued"), sched: t("waiting for their time"), uploading: t("uploading"), processing: t("processing"), done: t("done"), failed: t("failed"), paused: t("paused") };
    return `<div class="status">${Object.entries(c).map(([k, n]) => `${names[k] || k}: ${n}`).join(" · ")}</div>`;
  }
  const it = list[0], d = it[p];
  if (!d.enabled) return "";
  const s = pState(it, p);
  let html = `<b>${esc(s.txt)}</b>`;
  if (p === "tiktok" && d.status === "done" && d.mode !== "draft") html += `<div style="margin-top:4px">${t("It may take a few minutes for the video to process and be visible on your profile.")}</div>`;
  if (p === "tiktok" && d.status === "done" && d.mode === "draft") html += `<div style="margin-top:4px">${t("Open the notification in the TikTok app to finish and post it.")}</div>`;
  if (d.error) html += `<div style="margin-top:4px">${esc(d.error)}</div>`;
  if (d.warning) html += `<div style="margin-top:4px;color:var(--warn)">${esc(d.warning)}</div>`;
  const links = [];
  if (p === "youtube" && d.video_id) links.push(`<a href="https://youtu.be/${d.video_id}" target="_blank" rel="noopener">youtu.be/${d.video_id}</a>`, `<a href="https://studio.youtube.com/video/${d.video_id}/edit" target="_blank" rel="noopener">${t("in Studio")}</a>`);
  if (p === "tiktok" && d.post_id) {
    const u = S.accounts.tiktok && S.accounts.tiktok.username;
    links.push(`<a href="https://www.tiktok.com/${u ? "@" + esc(u) + "/" : ""}video/${d.post_id}" target="_blank" rel="noopener">${t("open in TikTok")}</a>`);
  }
  if (links.length) html += `<div class="row2">${links.join(" · ")}</div>`;
  return `<div class="status ${s.cls}">${html}</div>`;
}

function actionButtons(list) {
  const can = p => list.some(i => i[p].enabled && ["idle", "failed", "paused"].includes(i[p].status));
  const blocked = list.map(i => ["idle", "failed", "paused"].includes(i.tiktok.status) && ttProblem(i.tiktok)).find(Boolean);
  const busy = list.some(i => ["tiktok", "youtube"].some(p => ["queued", "uploading", "processing", "paused", "failed"].includes(i[p].status)));
  const done = list.some(i => ["tiktok", "youtube"].some(p => i[p].status === "done"));
  const consent = consentHtml(list.filter(i => ["idle", "failed", "paused"].includes(i.tiktok.status)));
  const ok = (can("tiktok") || can("youtube")) && !blocked;
  return `${consent ? `<div class="consent">${consent}</div>` : ""}
    ${blocked ? `<div class="note warn" style="width:100%">${esc(blocked)}</div>` : ""}
    <button class="btn primary" data-act="queueBoth" ${ok ? "" : "disabled"} title="${esc(blocked || "")}">${t("Add to queue")}</button>
    ${busy ? `<button class="btn" data-act="unqueue">${t("Remove from queue")}</button>` : ""}
    ${done ? `<button class="btn" data-act="reset" title="${t("Clear the 'uploaded' mark to upload again")}">${t("Upload again")}</button>` : ""}
    <div class="spacer"></div><button class="btn ghost danger" data-act="remove">${t("Remove from list")}</button>`;
}

function updateCounters() {
  const list = selItems();
  if (!list.length) return;
  const one = list.length === 1, it = list[0];
  const set = (id, n, max) => { const el = $("#" + id); if (el) { el.textContent = `${n} / ${max}`; el.classList.toggle("over", n > max); } };
  const live = s => { const el = $(s); return el ? el.value : null; };
  if (one) {
    const title = live("#fTitle") ?? it.title;
    set("cTitle", title.length, 100);
    const yt = live("#ytTitle");
    set("cYTitle", (yt || title).length, 100);
    set("cCap", (live("#ttCap") ?? ttCaption(it)).length, 2200);
  }
  const desc = live("#fDesc");
  set("cDesc", one ? (desc ?? it.description).length : Math.max(...list.map(i => i.description.length)), 5000);
  set("cTags", Math.max(...list.map(i => tagsLen(i.tags))), 500);
}

// ---------- tags ----------
const splitTags = s => s.split(/[,\n#]+/).map(x => x.trim()).filter(Boolean);
function renderTagsChips(list) {
  const box = $("#tags");
  if (!box) return;
  if (!$("#tagIn", box)) box.innerHTML = `<span id="tagChips" style="display:contents"></span><input id="tagIn" aria-label="${t("Tags")}">`;
  const all = new Map();
  list.forEach(i => i.tags.forEach(x => { const k = x.toLowerCase(); all.set(k, { x, n: (all.get(k)?.n || 0) + 1 }); }));
  $("#tagChips", box).innerHTML = [...all.values()].map(({ x, n }) => {
    const part = n < list.length;
    return `<span class="chip ${part ? "part" : ""}" title="${part ? t("on {n} of {m}", { n, m: list.length }) : ""}">#${esc(x)}${part ? `<button data-tagall="${esc(x)}" title="${t("Add to all")}">+</button>` : ""}<button data-tagdel="${esc(x)}" title="${t("Remove")}">×</button></span>`;
  }).join("");
  $("#tagIn", box).placeholder = all.size ? "" : t("add a tag…");
}
function bindTags(ids) {
  const box = $("#tags");
  if (!box) return;
  const after = () => { refreshEditor(selItems()); renderList(); };
  box.addEventListener("click", e => {
    const d = e.target.dataset;
    if (d.tagdel) { patchSel({ tags_remove: [d.tagdel] }, ids); after(); }
    else if (d.tagall) { patchSel({ tags_add: [d.tagall] }, ids); after(); }
    else $("#tagIn", box).focus();
  });
  const commit = inp => {
    const tags = splitTags(inp.value);
    inp.value = "";
    if (tags.length) { patchSel({ tags_add: tags }, ids); after(); }
  };
  box.addEventListener("keydown", e => {
    if (e.target.tagName !== "INPUT") return;
    if (e.key === "Enter" || e.key === ",") { e.preventDefault(); commit(e.target); }
    else if (e.key === "Backspace" && !e.target.value) {
      const list = selItems();
      const last = list[0].tags[list[0].tags.length - 1];
      if (list.length === 1 && last) { patchSel({ tags_remove: [last] }, ids); after(); }
    }
  });
  box.addEventListener("paste", e => {
    if (e.target.tagName !== "INPUT") return;
    const txt = e.clipboardData.getData("text");
    if (/[#,\n]/.test(txt)) { e.preventDefault(); e.target.value = txt; commit(e.target); }
  });
  box.addEventListener("focusout", e => { if (e.target.tagName === "INPUT" && e.target.value.trim()) commit(e.target); });
}

// ---------- frames ----------
function grabFrame(maxSide = 1280) {
  const v = $("#vid");
  if (!v || !v.videoWidth) { toast(t("The video has not loaded yet"), "error"); return null; }
  const k = Math.min(1, maxSide / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(v.videoWidth * k);
  c.height = Math.round(v.videoHeight * k);
  c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
  return c;
}
async function uploadThumb(id, blob) {
  if (blob.size > 2 * 1024 * 1024) { toast(t("The thumbnail is over 2 MB, YouTube will not accept it"), "error"); return; }
  await fetch("/api/thumb/" + id, { method: "POST", body: blob, headers: { "X-ClipQueue": "1" } });
  toast(t("YouTube thumbnail saved; it is set during upload"), "ok");
}
async function imageFileToJpeg(file) {
  const img = new Image();
  img.src = URL.createObjectURL(file);
  await img.decode();
  const k = Math.min(1, 1280 / Math.max(img.width, img.height));
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return new Promise(r => c.toBlob(r, "image/jpeg", 0.9));
}

// Without ffmpeg the server can't make preview frames: the browser makes them.
const posterTried = new Set();
let posterBusy = false;
async function makePosters() {
  if (S.has_ffmpeg || posterBusy) return;
  const todo = S.items.filter(i => !i.poster && !posterTried.has(i.id));
  if (!todo.length) return;
  posterBusy = true;
  for (const it of todo) {
    posterTried.add(it.id);
    try {
      const v = document.createElement("video");
      v.muted = true; v.preload = "auto"; v.src = "/media/" + it.id;
      await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = rej; setTimeout(rej, 15000); });
      v.currentTime = Math.min(v.duration * 0.15, Math.max(0, v.duration - 0.1));
      await new Promise((res, rej) => { v.onseeked = res; v.onerror = rej; setTimeout(rej, 15000); });
      const k = 360 / v.videoHeight;
      const c = document.createElement("canvas");
      c.width = Math.round(v.videoWidth * k); c.height = 360;
      c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
      const blob = await new Promise(r => c.toBlob(r, "image/jpeg", 0.8));
      await fetch("/api/poster/" + it.id, { method: "POST", body: blob, headers: { "X-ClipQueue": "1", "X-duration": String(v.duration), "X-width": String(v.videoWidth), "X-height": String(v.videoHeight) } });
      v.removeAttribute("src"); v.load();
    } catch (e) { /* format the browser can't play: no preview */ }
  }
  posterBusy = false;
}

// ---------- actions ----------
async function addFiles(kind) {
  try {
    const tm = toast(t("Opening the file picker…"), "", 0);
    const j = await api("/api/pick", { kind });
    tm.remove();
    if (j.added.length) { toast(t("Added: {n}", { n: j.added.length }), "ok"); sel = new Set(j.added); edKey = null; }
  } catch (e) { toast(e.message, "error"); }
}

function uploadDropped(files) {
  const vids = [...files].filter(f => /\.(mp4|mov|webm|m4v|mkv|avi)$/i.test(f.name));
  if (!vids.length) { toast(t("These are not videos"), "error"); return; }
  let i = 0;
  const tm = toast("", "", 0);
  const next = () => {
    if (i >= vids.length) { tm.textContent = t("Added: {n}", { n: vids.length }); tm.classList.add("ok"); setTimeout(() => tm.remove(), 2500); return; }
    const f = vids[i++];
    const x = new XMLHttpRequest();
    x.open("POST", "/api/upload?name=" + encodeURIComponent(f.name));
    x.setRequestHeader("X-ClipQueue", "1");
    x.upload.onprogress = e => { tm.textContent = t("Copying {i}/{n}: {name} {p}%", { i, n: vids.length, name: f.name, p: Math.round(100 * e.loaded / e.total) }); };
    x.onload = next;
    x.onerror = () => { toast(t("Not copied: {name}", { name: f.name }), "error"); next(); };
    x.send(f);
  };
  next();
}

async function queueIds(ids, platforms) {
  const j = await api("/api/queue", { ids, platforms });
  const on = p => ids.some(id => { const it = S.items.find(i => i.id === id); return it && it[p] && it[p].enabled; });
  const need = platforms.filter(p => !S.accounts[p] && on(p));
  if (need.length) toast(t("Queued, but {p} is not connected", { p: need.map(p => (p === "tiktok" ? "TikTok" : "YouTube")).join(" + ") }), "error", 5000);
  if (j.problems && j.problems.length) toast(j.problems.slice(0, 4).join("\n"), "error", 6000);
  else if (!need.length) toast(t("Queued"), "ok");
}

async function act(a) {
  const ids = [...sel];
  const it = selItems()[0];
  const after = () => { refreshEditor(selItems()); renderList(); };
  switch (a) {
    case "addFiles": return addFiles("files");
    case "addFolder": return addFiles("folder");
    case "connectTT": return connect("tiktok");
    case "reveal": return api("/api/reveal/" + it.id, {});
    case "ttCover": {
      const v = $("#vid");
      if (!v) return;
      await patchSel({ tiktok: { cover_ms: Math.round(v.currentTime * 1000) } });
      after();
      return toast(t("TikTok cover: frame at {s} s", { s: v.currentTime.toFixed(2) }), "ok");
    }
    case "ttCoverClear": await patchSel({ tiktok: { cover_ms: null } }); return after();
    case "ttCapReset": {
      const cap = $("#ttCap");
      if (cap) delete cap.dataset.dirty;
      await patchSel({ tiktok: { caption: null } });
      return after();
    }
    case "ytThumb": {
      const c = grabFrame();
      if (c) c.toBlob(b => uploadThumb(it.id, b), "image/jpeg", 0.9);
      return;
    }
    case "ytThumbFile": {
      const inp = document.createElement("input");
      inp.type = "file"; inp.accept = "image/*";
      inp.onchange = async () => { if (inp.files[0]) uploadThumb(it.id, await imageFileToJpeg(inp.files[0])); };
      return inp.click();
    }
    case "ytThumbClear": return api("/api/items/thumb_clear", { ids });
    case "ttClearTime": await patchSel({ tiktok: { schedule_at: null } }); return after();
    case "ytClearTime": await patchSel({ youtube: { publish_at: null } }); return after();
    case "ytLists": return loadYtLists(true);
    case "descEnd": case "descStart": {
      const v = $("#descAdd").value.trim();
      if (!v) return;
      await patchSel(a === "descEnd" ? { description_append: v } : { description_prepend: v });
      $("#descAdd").value = "";
      return;
    }
    case "queueBoth": return queueIds(ids, ["tiktok", "youtube"]);
    case "queueTT": return queueIds(targetIds(), ["tiktok"]);
    case "queueYT": return queueIds(targetIds(), ["youtube"]);
    case "queueAll": return queueIds(targetIds(), ["tiktok", "youtube"]);
    case "unqueue": return api("/api/unqueue", { ids: sel.size ? ids : targetIds(), platforms: ["tiktok", "youtube"] });
    case "reset": {
      if (!ids.length) return;
      if (!(await confirmBox(t("Clear the 'uploaded' mark? You can then upload the video again (it will appear on the platform a second time)."), t("Clear mark")))) return;
      return api("/api/reset", { ids, platforms: ["tiktok", "youtube"] });
    }
    case "remove": {
      if (!ids.length) return;
      if (!(await confirmBox(t("Remove {n} from the list? Your files on disk are not deleted.", { n: nVideos(ids.length) }), t("Remove")))) return;
      sel.clear();
      return api("/api/items/remove", { ids });
    }
    case "ttOn": case "ttOff": case "ytOn": case "ytOff": {
      const p = a.startsWith("tt") ? "tiktok" : "youtube";
      await patchSel({ [p]: { enabled: a.endsWith("On") } }, targetIds());
      return render();
    }
    case "rename": return openRename();
    case "schedule": return openSchedule();
    case "applyTpl": return openApplyTpl();
    case "saveTpl": return saveAsTemplate();
  }
}

function menu(x, y, entries) {
  closeMenu();
  const m = document.createElement("div");
  m.className = "menu";
  m.id = "menu";
  m.innerHTML = entries.map(e => (e === "-" ? "<hr>" : `<button data-act="${e[0]}">${esc(e[1])}</button>`)).join("");
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + "px";
  m.style.top = Math.min(y, innerHeight - r.height - 8) + "px";
  m.addEventListener("click", e => { const b = e.target.closest("button"); if (b && !b.dataset.act.startsWith("_")) { closeMenu(); act(b.dataset.act); } });
}
const closeMenu = () => { const m = $("#menu"); if (m) m.remove(); };
const moreEntries = () => [["unqueue", t("Remove from queue")], ["reset", t("Upload again (clear mark)")], "-",
  ["ttOn", t("Turn TikTok on")], ["ttOff", t("Turn TikTok off")], ["ytOn", t("Turn YouTube on")], ["ytOff", t("Turn YouTube off")], "-",
  ["rename", t("Rename…")], ["schedule", t("Schedule…")], ["applyTpl", t("Apply template…")], "-", ["remove", t("Remove from list")]];

// ---------- dialogs ----------
function modal(title, body, foot, wide) {
  const bg = document.createElement("div");
  bg.className = "modal-bg";
  bg.innerHTML = `<div class="modal ${wide ? "wide" : ""}" role="dialog" aria-label="${esc(title)}"><div class="mh"><h2>${title}</h2><button class="x" data-close aria-label="${t("Close")}">×</button></div>
    <div class="mb">${body}</div>${foot ? `<div class="mf">${foot}</div>` : ""}</div>`;
  document.body.appendChild(bg);
  const close = () => bg.remove();
  bg.addEventListener("mousedown", e => { if (e.target === bg) close(); });
  $("[data-close]", bg).onclick = close;
  bg.close = close;
  return bg;
}
function confirmBox(text, okLabel) {
  return new Promise(res => {
    const m = modal(t("Confirm"), `<p style="margin:0">${esc(text)}</p>`, `<button class="btn" data-close2>${t("Cancel")}</button><button class="btn primary" id="cfOk">${esc(okLabel)}</button>`);
    const done = v => { m.close(); res(v); };
    $("[data-close2]", m).onclick = () => done(false);
    $("[data-close]", m).onclick = () => done(false);
    $("#cfOk", m).onclick = () => done(true);
    $("#cfOk", m).focus();
  });
}
function ask(title, label, value) {
  return new Promise(res => {
    const m = modal(title, `<div class="field"><label>${esc(label)}</label><input type="text" id="askIn" value="${esc(value || "")}"></div>`,
      `<button class="btn" data-close2>${t("Cancel")}</button><button class="btn primary" id="askOk">${t("Save")}</button>`);
    const inp = $("#askIn", m);
    const done = v => { m.close(); res(v); };
    $("[data-close2]", m).onclick = () => done(null);
    $("[data-close]", m).onclick = () => done(null);
    $("#askOk", m).onclick = () => done(inp.value.trim());
    inp.addEventListener("keydown", e => { if (e.key === "Enter") done(inp.value.trim()); });
    inp.focus();
    inp.select();
  });
}
const orderedSel = () => S.items.filter(i => sel.has(i.id));

function openRename() {
  const list = orderedSel();
  if (!list.length) return toast(t("Select videos first"), "error");
  if (list.length === 1) { editingTitle = list[0].id; return renderList(); }
  const m = modal(t("Rename {n}", { n: nVideos(list.length) }), `
    <div class="field"><label>${t("Name pattern")}</label><input type="text" id="rnPat" value="{title}"></div>
    <div class="note">${t("{n} is the number, {nn} a two-digit number, {name} the file name, {title} the current title. Example: Devlog #{n} - {title}")}</div>
    <div class="grid2"><div class="field"><label>${t("Start at")}</label><input type="number" id="rnStart" value="1"></div>
    <div class="field"><label>${t("Step")}</label><input type="number" id="rnStep" value="1"></div></div>
    <div class="grid2"><div class="field"><label>${t("Find")}</label><input type="text" id="rnFind"></div>
    <div class="field"><label>${t("Replace with")}</label><input type="text" id="rnRepl"></div></div>
    ${check("_rnClean", t("Turn _ and - between words into spaces"))}
    <div class="lbl" style="margin-top:10px">${t("Result")}</div><div class="plist" id="rnPrev"></div>`,
    `<button class="btn" data-close2>${t("Cancel")}</button><button class="btn primary" id="rnOk">${t("Rename")}</button>`);
  const calc = () => {
    const pat = $("#rnPat", m).value, st = +$("#rnStart", m).value || 0, step = +$("#rnStep", m).value || 1;
    const f = $("#rnFind", m).value, r = $("#rnRepl", m).value, clean = $("[data-check=_rnClean]", m).checked;
    return list.map((it, k) => {
      const n = st + k * step;
      const base = it.file_name.replace(/\.[^.]+$/, "");
      let x = pat.replace(/\{nn\}/g, pad(n)).replace(/\{n\}/g, n).replace(/\{name\}/g, base).replace(/\{title\}/g, it.title);
      if (f) x = x.split(f).join(r);
      if (clean) x = x.replace(/[_]+/g, " ").replace(/(\S)-(\S)/g, "$1 $2").replace(/\s+/g, " ").trim();
      return [it, x];
    });
  };
  const prev = () => { $("#rnPrev", m).innerHTML = calc().map(([it, x]) => `<div><span class="o">${esc(it.title)}</span><span class="arrow">→</span><span class="n">${esc(x)}</span></div>`).join(""); };
  m.addEventListener("input", prev);
  m.addEventListener("change", prev);
  prev();
  $("[data-close2]", m).onclick = m.close;
  $("#rnOk", m).onclick = async () => {
    const patches = {};
    calc().forEach(([it, x]) => { patches[it.id] = { title: x }; it.title = x; });
    await api("/api/items/patch", { patches });
    m.close();
    render();
    toast(t("Renamed"), "ok");
  };
  $("#rnPat", m).focus();
}

function nextHour() {
  const d = new Date();
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return toLocalInput(d.toISOString());
}
function openSchedule() {
  const list = orderedSel();
  if (!list.length) return toast(t("Select videos first"), "error");
  // the latest time already set on other videos, to continue the schedule after it
  const lastSched = S.items.filter(i => !sel.has(i.id)).flatMap(i => [i.tiktok.enabled && i.tiktok.schedule_at, i.youtube.enabled && i.youtube.publish_at])
    .filter(x => future(x)).sort().pop() || null;
  const m = modal(t("Schedule {n}", { n: nVideos(list.length) }), `
    <div class="radio-row">${check("_sTT", "TikTok")}${check("_sYT", "YouTube")}</div>
    <div class="field">${seg("_sMode", [["int", t("At equal intervals")], ["slots", t("At set times every day")]])}</div>
    <div class="field"><label>${t("First video")} ${lastSched ? `<a href="#" id="sAfter">${t("after the last scheduled video ({time})", { time: fmtTime(lastSched) })}</a>` : ""}</label><input type="datetime-local" id="sStart" value="${nextHour()}"></div>
    <div id="sInt">
      <div class="presets">${[[12, 60, t("Every 12 hours")], [1, 1440, t("Every day")], [2, 1440, t("Every other day")], [1, 10080, t("Every week")]].map(([n, u, l]) => `<button class="btn small" data-every="${n}" data-unit="${u}">${l}</button>`).join("")}</div>
      <div class="grid2"><div class="field"><label>${t("Then every")}</label><input type="number" id="sEvery" value="${S.settings.sched_every || 1}" min="1"></div>
      <div class="field"><label>&nbsp;</label><select id="sUnit"><option value="1">${t("minutes")}</option><option value="60">${t("hours")}</option><option value="1440">${t("days")}</option><option value="10080">${t("weeks")}</option></select></div></div></div>
    <div id="sSlots" style="display:none"><div class="field"><label>${t("Posting times")}</label><input type="text" id="sTimes" value="12:00, 19:00"></div>
      <div class="note">${t("Comma separated. Videos take the next free slots starting from the first date.")}</div></div>
    <div class="lbl" style="margin-top:10px">${t("In list order")}</div><div class="plist" id="sPrev"></div>
    <div class="note">${t("YouTube: videos upload right away as private and go public by themselves. TikTok: RotmillsClipQueue posts each one at its time; posts missed while it was closed go out on the next start.")}</div>`,
    `<button class="btn ghost danger" id="sClear">${t("Clear times of selected")}</button><div class="spacer"></div><button class="btn" data-close2>${t("Cancel")}</button><button class="btn primary" id="sOk">${t("Apply")}</button>`);
  let mode = "int";
  $("[data-check=_sTT]", m).checked = list.some(i => i.tiktok.enabled) || !list.some(i => i.youtube.enabled);
  $("[data-check=_sYT]", m).checked = list.some(i => i.youtube.enabled);
  const segEl = $("[data-seg=_sMode]", m);
  const calc = () => {
    const start = new Date($("#sStart", m).value);
    if (isNaN(start)) return [];
    if (mode === "int") {
      const step = (+$("#sEvery", m).value || 1) * (+$("#sUnit", m).value) * 60000;
      return list.map((it, k) => [it, new Date(start.getTime() + k * step)]);
    }
    const times = $("#sTimes", m).value.split(/[,; ]+/).map(s => s.match(/^(\d{1,2})[:.](\d{2})$/)).filter(Boolean).map(x => [+x[1], +x[2]]).sort((a, b) => a[0] * 60 + a[1] - b[0] * 60 - b[1]);
    if (!times.length) return [];
    const out = [];
    const day = new Date(start); day.setHours(0, 0, 0, 0);
    for (let d = 0; out.length < list.length && d < 3650; d++) {
      for (const [h, mi] of times) {
        const x = new Date(day); x.setDate(day.getDate() + d); x.setHours(h, mi, 0, 0);
        if (x >= start && out.length < list.length) out.push([list[out.length], x]);
      }
    }
    return out;
  };
  const prev = () => { $("#sPrev", m).innerHTML = calc().map(([it, x]) => `<div><span class="n">${esc(it.title)}</span><span class="o" style="flex:none">${fmtTime(x.toISOString())}</span></div>`).join(""); };
  const setMode = v => { mode = v; $$("button", segEl).forEach(b => b.classList.toggle("on", b.dataset.v === v)); $("#sInt", m).style.display = v === "int" ? "" : "none"; $("#sSlots", m).style.display = v === "slots" ? "" : "none"; prev(); };
  segEl.onclick = e => { const b = e.target.closest("button"); if (b) setMode(b.dataset.v); };
  m.addEventListener("input", prev);
  m.addEventListener("change", prev);
  $("#sUnit", m).value = String(S.settings.sched_unit || 1440);
  const stepMs = () => (+$("#sEvery", m).value || 1) * (+$("#sUnit", m).value) * 60000;
  $$("[data-every]", m).forEach(b => (b.onclick = () => { $("#sEvery", m).value = b.dataset.every; $("#sUnit", m).value = b.dataset.unit; prev(); }));
  const after = $("#sAfter", m);
  if (after) after.onclick = e => { e.preventDefault(); $("#sStart", m).value = toLocalInput(new Date(new Date(lastSched).getTime() + stepMs()).toISOString()); prev(); };
  setMode("int");
  $("[data-close2]", m).onclick = m.close;
  const plats = () => [$("[data-check=_sTT]", m).checked && "tiktok", $("[data-check=_sYT]", m).checked && "youtube"].filter(Boolean);
  $("#sOk", m).onclick = async () => {
    const ps = plats();
    if (!ps.length) return toast(t("Tick TikTok or YouTube"), "error");
    const patches = {};
    for (const [it, x] of calc()) {
      const p = {};
      if (ps.includes("tiktok")) p.tiktok = { schedule_at: x.toISOString(), enabled: true };
      if (ps.includes("youtube")) p.youtube = { publish_at: x.toISOString(), enabled: true };
      patches[it.id] = p;
      deepMerge(it, p);
    }
    await api("/api/items/patch", { patches });
    if (mode === "int") api("/api/settings", { sched_every: +$("#sEvery", m).value || 1, sched_unit: +$("#sUnit", m).value });
    m.close();
    render();
    toast(t("Times are set. To make them work, click Upload → add to queue"), "ok", 5000);
  };
  $("#sClear", m).onclick = async () => {
    const ps = plats(), patch = {};
    if (ps.includes("tiktok")) patch.tiktok = { schedule_at: null };
    if (ps.includes("youtube")) patch.youtube = { publish_at: null };
    await patchSel(patch, list.map(i => i.id));
    m.close();
    render();
  };
}

// ---------- templates ----------
function tplSummary(x) {
  const a = [];
  if (x.description) a.push(t("description, {n} chars", { n: x.description.length }));
  if (x.tags && x.tags.length) a.push(hashLine(x.tags.slice(0, 6)) + (x.tags.length > 6 ? " …" : ""));
  if (x.tiktok) a.push("TikTok: " + (x.tiktok.enabled === false ? t("off") : x.tiktok.mode === "draft" ? t("draft") : (PRIV_TT()[x.tiktok.privacy] || t("privacy not chosen"))));
  if (x.youtube) a.push("YouTube: " + (x.youtube.enabled === false ? t("off") : PRIV_YT()[x.youtube.privacy] || ""));
  return a.join(" · ") || t("empty");
}
const saveTemplates = () => api("/api/templates", { templates: S.templates });

async function saveAsTemplate() {
  const list = selItems();
  if (!list.length) return;
  const name = await ask(t("Save as template"), t("Template name"), list.length === 1 ? list[0].title : t("Template"));
  if (!name) return;
  const c = p => { const v = common(p, list); return v === MIXED ? undefined : v; };
  const snap = (p, keys) => { const o = {}; keys.forEach(k => { const v = c(p + "." + k); if (v !== undefined) o[k] = v; }); return o; };
  const desc = c("description");
  const tags = list.length === 1 ? list[0].tags.slice() : list[0].tags.filter(x => list.every(i => i.tags.some(y => y.toLowerCase() === x.toLowerCase())));
  S.templates.push({ id: Math.random().toString(36).slice(2, 10), name, description: desc || "", tags, tiktok: snap("tiktok", SNAP_TT), youtube: snap("youtube", SNAP_YT) });
  await saveTemplates();
  toast(t("Template \"{name}\" saved", { name }), "ok");
}

function openTemplates() {
  const m = modal(t("Templates"), `<div class="note" style="margin:0 0 10px">${t("A template holds a description, tags and platform settings that you can apply to selected videos at once. Quickest way: set up one video and click Save as template.")}</div><div id="tplList"></div>`,
    `<button class="btn" id="tplNew">${t("+ Empty template")}</button><div class="spacer"></div><button class="btn primary" data-close2>${t("Done")}</button>`, true);
  const draw = () => {
    $("#tplList", m).innerHTML = S.templates.map((x, k) => `<div class="tpl" data-k="${k}">
      <div class="th"><input type="text" data-f="name" value="${esc(x.name)}" aria-label="${t("Template name")}"><button class="btn small ghost danger" data-del>${t("Delete")}</button></div>
      <div class="field"><label>${t("Description")}</label><textarea data-f="description" rows="3">${esc(x.description || "")}</textarea></div>
      <div class="field"><label>${t("Tags, comma separated")}</label><input type="text" data-f="tags" value="${esc((x.tags || []).join(", "))}"></div>
      <div class="sum">${esc(tplSummary(x))}</div></div>`).join("") || `<div class="hint">${t("No templates yet")}</div>`;
  };
  draw();
  let tm;
  m.addEventListener("input", e => {
    const box = e.target.closest(".tpl");
    if (!box) return;
    const x = S.templates[+box.dataset.k], f = e.target.dataset.f;
    x[f] = f === "tags" ? splitTags(e.target.value) : e.target.value;
    clearTimeout(tm); tm = setTimeout(saveTemplates, 400);
  });
  m.addEventListener("click", async e => {
    if (e.target.dataset.del !== undefined) {
      const k = +e.target.closest(".tpl").dataset.k;
      if (!(await confirmBox(t("Delete template \"{name}\"?", { name: S.templates[k].name }), t("Delete")))) return;
      S.templates.splice(k, 1); await saveTemplates(); draw();
    }
  });
  $("#tplNew", m).onclick = async () => { S.templates.push({ id: Math.random().toString(36).slice(2, 10), name: t("New template"), description: "", tags: [] }); await saveTemplates(); draw(); };
  $("[data-close2]", m).onclick = m.close;
}

function openApplyTpl() {
  const list = orderedSel();
  if (!list.length) return toast(t("Select videos first"), "error");
  if (!S.templates.length) return toast(t("No templates yet: set up a video and click Save as template"), "error", 5000);
  const m = modal(t("Template for {n}", { n: nVideos(list.length) }), `
    <div class="field"><div class="lbl">${t("Template")}</div><select id="taSel">${S.templates.map((x, k) => `<option value="${k}">${esc(x.name)}</option>`).join("")}</select><div class="note" id="taSum"></div></div>
    <div class="field"><div class="lbl">${t("Description")}</div>${seg("_taDesc", [["replace", t("Replace")], ["append", t("Add at the end")], ["skip", t("Keep")]])}</div>
    <div class="field"><div class="lbl">${t("Tags")}</div>${seg("_taTags", [["replace", t("Replace")], ["add", t("Add to existing")], ["skip", t("Keep")]])}</div>
    ${check("_taTT", t("TikTok settings (privacy, interactions, labels…)"))}${check("_taYT", t("YouTube settings (visibility, category, playlist…)"))}`,
    `<button class="btn" data-close2>${t("Cancel")}</button><button class="btn primary" id="taOk">${t("Apply")}</button>`);
  const st = { _taDesc: "replace", _taTags: "add" };
  const drawSeg = () => $$("[data-seg]", m).forEach(el => $$("button", el).forEach(b => b.classList.toggle("on", st[el.dataset.seg] === b.dataset.v)));
  $$("[data-seg]", m).forEach(el => (el.onclick = e => { const b = e.target.closest("button"); if (b) { st[el.dataset.seg] = b.dataset.v; drawSeg(); } }));
  drawSeg();
  const sum = () => { const x = S.templates[+$("#taSel", m).value]; $("#taSum", m).textContent = tplSummary(x); $("[data-check=_taTT]", m).checked = !!(x.tiktok && Object.keys(x.tiktok).length); $("[data-check=_taYT]", m).checked = !!(x.youtube && Object.keys(x.youtube).length); };
  $("#taSel", m).onchange = sum;
  sum();
  $("[data-close2]", m).onclick = m.close;
  $("#taOk", m).onclick = async () => {
    const x = S.templates[+$("#taSel", m).value];
    const patch = {};
    if (st._taDesc === "replace") patch.description = x.description || "";
    if (st._taDesc === "append" && x.description) patch.description_append = x.description;
    if (st._taTags === "replace") patch.tags = (x.tags || []).slice();
    if (st._taTags === "add" && x.tags && x.tags.length) patch.tags_add = x.tags.slice();
    if ($("[data-check=_taTT]", m).checked && x.tiktok) patch.tiktok = { ...x.tiktok };
    if ($("[data-check=_taYT]", m).checked && x.youtube) patch.youtube = { ...x.youtube };
    await patchSel(patch, list.map(i => i.id));
    m.close();
    edKey = null;
    render();
    toast(t("Template applied"), "ok");
  };
}

// ---------- settings and accounts ----------
function openSettings() {
  const s = S.settings, r = S.redirect || {}, bk = S.builtin_keys || {};
  const own = !!(s.google_client_id || s.tiktok_client_key);
  const m = modal(t("Settings"), `
    <div class="grid2">
      <div class="field"><div class="lbl">${t("Language")}</div><select id="sLang"><option value="en">English</option><option value="ru">Русский</option></select></div>
      <div></div>
    </div>
    <details open><summary>${t("Captions and queue")}</summary>
      <div class="lbl" style="margin-top:8px">${t("The TikTok caption is built from")}</div>
      <div class="radio-row">${check("s.tiktok_caption_title", t("title"))}${check("s.tiktok_caption_description", t("description"))}${check("s.tiktok_caption_tags", t("tags as #hashtags"))}</div>
      ${check("s.youtube_hashtags_in_description", t("YouTube: add tags as #hashtags at the end of the description"))}
      <div class="grid2">
        <div class="field"><label>${t("Pause between TikTok posts without a time, min")}</label><input type="number" min="0" id="sGap" value="${s.tiktok_gap_minutes}"></div>
        <div class="field"><label>${t("YouTube uploads at once")}</label><input type="number" min="1" max="4" id="sPar" value="${s.youtube_parallel}"></div>
      </div>
      ${check("s.pause_late_tiktok", t("Pause TikTok posts missed while RotmillsClipQueue was closed (otherwise they go out on the next start)"))}
      ${check("s.autostart", t("Start RotmillsClipQueue with Windows (in the background, no window)"))}
    </details>
    <details ${own || !(bk.tiktok && bk.youtube) ? "open" : ""}><summary>${t("Your own API keys (optional)")}</summary>
      <div class="note">${bk.tiktok && bk.youtube ? t("RotmillsClipQueue has its own keys built in, so you can just click Connect. Fill these only if you want to use your own Google Cloud project or TikTok developer app.") : t("This build has no built-in keys. Create your own as described below.")}</div>
      <h4>YouTube (Google Cloud)</h4>
      <ol class="steps">
        <li>${t("Create a project in the {a}Google Cloud Console{b} and enable {c}YouTube Data API v3{d}.", { a: '<a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener">', b: "</a>", c: '<a href="https://console.cloud.google.com/apis/library/youtube.googleapis.com" target="_blank" rel="noopener">', d: "</a>" })}</li>
        <li>${t("In {a}Google Auth Platform{b} choose External and add yourself under Audience → Test users.", { a: '<a href="https://console.cloud.google.com/auth/branding" target="_blank" rel="noopener">', b: "</a>" })}</li>
        <li>${t("{a}Create a client{b} of type Desktop app and copy its Client ID and Client secret here.", { a: '<a href="https://console.cloud.google.com/auth/clients/create" target="_blank" rel="noopener">', b: "</a>" })}</li>
      </ol>
      <div class="grid2"><div class="field"><label>Client ID</label><input type="text" id="gId" value="${esc(s.google_client_id)}"></div>
      <div class="field"><label>Client secret</label><input type="text" id="gSec" value="${esc(s.google_client_secret)}"></div></div>
      <h4>TikTok (developers.tiktok.com)</h4>
      <ol class="steps">
        <li>${t("Create an app on {a}developers.tiktok.com{b} with Login Kit and Content Posting API (scopes user.info.basic, video.upload, video.publish).", { a: '<a href="https://developers.tiktok.com/apps" target="_blank" rel="noopener">', b: "</a>" })}</li>
        <li>${t("In Login Kit, choose Desktop and add this Redirect URI:")}
          <div class="copy"><code>${esc(r.tiktok || "")}</code><button class="btn small" data-copy="${esc(r.tiktok || "")}">${t("Copy")}</button></div></li>
        <li>${t("Copy the Client key and Client secret here.")}</li>
      </ol>
      <div class="grid2"><div class="field"><label>Client key</label><input type="text" id="tKey" value="${esc(s.tiktok_client_key)}"></div>
      <div class="field"><label>Client secret</label><input type="text" id="tSec" value="${esc(s.tiktok_client_secret)}"></div></div>
    </details>
    <div class="note">${t("RotmillsClipQueue {v}. Your data stays on this computer. Closing the browser tab does not stop uploads.", { v: S.version || "" })}</div>`,
    `<button class="btn ghost danger" id="sQuit">${t("Quit RotmillsClipQueue")}</button><div class="spacer"></div><button class="btn" data-close2>${t("Cancel")}</button><button class="btn primary" id="sSave">${t("Save")}</button>`, true);
  $("#sLang", m).value = lang();
  $$("[data-check]", m).forEach(el => { const k = el.dataset.check.slice(2); el.checked = k === "autostart" || k === "pause_late_tiktok" ? !!s[k] : s[k] !== false; });
  m.addEventListener("click", e => {
    if (e.target.dataset.copy) {
      navigator.clipboard.writeText(e.target.dataset.copy).then(() => toast(t("Copied"), "ok", 1500), () => toast(e.target.dataset.copy, "", 6000));
    }
  });
  $("[data-close2]", m).onclick = m.close;
  $("#sQuit", m).onclick = async () => {
    const busy = S.items.some(i => ["uploading", "processing", "queued"].some(st => i.tiktok.status === st || i.youtube.status === st));
    if (!(await confirmBox(busy ? t("Some videos are queued or uploading. Quit anyway? Uploads continue on the next start.") : t("Quit RotmillsClipQueue?"), t("Quit")))) return;
    await api("/api/quit", {}).catch(() => {});
    document.body.innerHTML = `<div class="empty" style="margin-top:20vh">${t("RotmillsClipQueue is closed. Start it again from its shortcut.")}</div>`;
  };
  $("#sSave", m).onclick = async () => {
    const body = {
      lang: $("#sLang", m).value,
      google_client_id: $("#gId", m).value.trim(), google_client_secret: $("#gSec", m).value.trim(),
      tiktok_client_key: $("#tKey", m).value.trim(), tiktok_client_secret: $("#tSec", m).value.trim(),
      tiktok_gap_minutes: +$("#sGap", m).value || 0, youtube_parallel: Math.max(1, Math.min(4, +$("#sPar", m).value || 2)),
    };
    $$("[data-check]", m).forEach(el => (body[el.dataset.check.slice(2)] = el.checked));
    await api("/api/settings", body);
    m.close();
    toast(t("Saved"), "ok");
  };
}

function connect(p) {
  if (!(S.keys_ready || {})[p]) { toast(t("Add your {p} API keys in Settings first", { p: p === "tiktok" ? "TikTok" : "Google" }), "error"); return openSettings(); }
  window.open(`/oauth/${p}/start`, "oauth", "width=560,height=760");
}
function accountClick(p, e) {
  const a = S.accounts[p];
  if (!a || a.broken) return connect(p);
  const r = e.currentTarget.getBoundingClientRect();
  menu(r.left, r.bottom + 4, [["_re_" + p, t("Reconnect")], ["_off_" + p, t("Disconnect")]]);
}

async function loadCreator() {
  if (!S.accounts.tiktok) { creator = null; creatorError = ""; return; }
  creatorAt = Date.now();
  try {
    creator = await api("/api/tiktok/creator");
    creatorError = "";
  } catch (e) {
    creator = null;
    creatorError = t("TikTok can't accept posts from this account right now. Please try again later.") + " (" + e.message + ")";
  }
  edKey = null;
  renderEditor();
}
async function loadYtLists(force) {
  try {
    const j = await api(S.accounts.youtube ? "/api/youtube/playlists" : "/api/youtube/categories");
    ytCats = j.categories || ytCats;
    if (j.items) ytLists = j.items;
    edKey = null; renderEditor();
    if (force) toast(t("Playlists refreshed"), "ok", 1500);
  } catch (e) { if (force) toast(e.message, "error"); }
}

// ---------- list: mouse and keyboard ----------
function onRowClick(e) {
  const row = e.target.closest(".row");
  if (!row || e.target.closest("#titleEdit")) return;
  const id = row.dataset.id;
  const vis = visibleItems().map(i => i.id);
  if (e.target.matches("[data-ck]")) {
    sel.has(id) ? sel.delete(id) : sel.add(id);
    anchor = id;
  } else if (e.shiftKey && anchor) {
    const a = vis.indexOf(anchor), b = vis.indexOf(id);
    if (!e.ctrlKey) sel.clear();
    vis.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(x => sel.add(x));
  } else if (e.ctrlKey || e.metaKey) {
    sel.has(id) ? sel.delete(id) : sel.add(id);
    anchor = id;
  } else {
    sel = new Set([id]);
    anchor = id;
  }
  render();
}

function bindList() {
  const list = $("#list");
  list.addEventListener("click", e => {
    const b = e.target.closest("[data-act]");
    if (b) return act(b.dataset.act);
    onRowClick(e);
  });
  list.addEventListener("dblclick", e => {
    const x = e.target.closest("[data-title]");
    if (!x) return;
    editingTitle = x.closest(".row").dataset.id;
    renderList();
  });
  list.addEventListener("keydown", e => {
    if (e.target.id !== "titleEdit") return;
    if (e.key === "Enter") e.target.blur();
    if (e.key === "Escape") { editingTitle = null; renderList(); }
  });
  list.addEventListener("focusout", async e => {
    if (e.target.id !== "titleEdit" || !editingTitle) return;
    const id = editingTitle, v = e.target.value.trim();
    editingTitle = null;
    if (v) { const it = S.items.find(i => i.id === id); if (it) it.title = v; await api("/api/items/patch", { ids: [id], patch: { title: v } }); }
    render();
  });
  list.addEventListener("contextmenu", e => {
    const row = e.target.closest(".row");
    if (!row) return;
    e.preventDefault();
    if (!sel.has(row.dataset.id)) { sel = new Set([row.dataset.id]); render(); }
    menu(e.clientX, e.clientY, [["queueBoth", t("Queue for TikTok + YouTube")], ["queueTT", t("Queue for TikTok only")], ["queueYT", t("Queue for YouTube only")], "-", ...moreEntries()]);
  });
  list.addEventListener("dragstart", e => {
    const row = e.target.closest(".row");
    if (!row) return;
    if (!sel.has(row.dataset.id)) { sel = new Set([row.dataset.id]); render(); }
    dragIds = S.items.filter(i => sel.has(i.id)).map(i => i.id);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/x-clipqueue", "1");
    requestAnimationFrame(() => $$(".row", list).forEach(r => r.classList.toggle("dragging", dragIds.includes(r.dataset.id))));
  });
  list.addEventListener("dragover", e => {
    if (!dragIds) return;
    e.preventDefault();
    $$(".drop-before,.drop-after", list).forEach(r => r.classList.remove("drop-before", "drop-after"));
    const row = e.target.closest(".row");
    if (!row) return;
    const r = row.getBoundingClientRect();
    row.classList.add(e.clientY < r.top + r.height / 2 ? "drop-before" : "drop-after");
  });
  list.addEventListener("drop", e => {
    if (!dragIds) return;
    e.preventDefault();
    const row = $(".drop-before,.drop-after", list);
    if (row && !dragIds.includes(row.dataset.id)) {
      const afterRow = row.classList.contains("drop-after");
      const rest = S.items.filter(i => !dragIds.includes(i.id));
      const pos = rest.findIndex(i => i.id === row.dataset.id) + (afterRow ? 1 : 0);
      rest.splice(pos, 0, ...S.items.filter(i => dragIds.includes(i.id)));
      S.items = rest;
      api("/api/items/reorder", { ids: rest.map(i => i.id) });
    }
    dragIds = null;
    render();
  });
  list.addEventListener("dragend", () => { dragIds = null; render(); });
}

function moveSel(dir) {
  if (!sel.size) return;
  const arr = S.items.slice();
  const idx = arr.map((it, i) => (sel.has(it.id) ? i : -1)).filter(i => i >= 0);
  if (dir < 0 && idx[0] === 0) return;
  if (dir > 0 && idx[idx.length - 1] === arr.length - 1) return;
  (dir < 0 ? idx : idx.reverse()).forEach(i => { const j = i + dir; [arr[i], arr[j]] = [arr[j], arr[i]]; });
  S.items = arr;
  api("/api/items/reorder", { ids: arr.map(i => i.id) });
  render();
}

function bindGlobal() {
  $("#bAddFiles").onclick = () => addFiles("files");
  $("#bAddFolder").onclick = () => addFiles("folder");
  $("#bSettings").onclick = openSettings;
  $("#bTemplates").onclick = openTemplates;
  $("#bRename").onclick = openRename;
  $("#bSchedule").onclick = openSchedule;
  $("#bApplyTpl").onclick = openApplyTpl;
  $("#bLog").onclick = () => $("#log").classList.toggle("open");
  $("#bLogClose").onclick = () => $("#log").classList.remove("open");
  $("#bLogClear").onclick = () => api("/api/log/clear", {});
  $("#accTT").onclick = e => accountClick("tiktok", e);
  $("#accYT").onclick = e => accountClick("youtube", e);
  $("#tabs").onclick = e => { const b = e.target.closest("button"); if (b) { filter = b.dataset.f; render(); } };
  $("#selAll").onchange = e => { const vis = visibleItems(); if (e.target.checked) vis.forEach(i => sel.add(i.id)); else vis.forEach(i => sel.delete(i.id)); render(); };
  $("#bQueue").onclick = e => {
    const r = e.currentTarget.getBoundingClientRect();
    const n = targetIds().length;
    menu(r.left, r.bottom + 4, [["queueAll", t("TikTok + YouTube ({n})", { n })], ["queueTT", t("TikTok only ({n})", { n })], ["queueYT", t("YouTube only ({n})", { n })]]);
  };
  $("#bMore").onclick = e => { const r = e.currentTarget.getBoundingClientRect(); menu(r.right - 220, r.bottom + 4, moreEntries()); };
  $("#ed").addEventListener("click", e => { const b = e.target.closest("[data-act]"); if (b) { e.preventDefault(); act(b.dataset.act); } });
  document.addEventListener("click", async e => {
    const b = e.target.closest("#menu button");
    if (b && b.dataset.act.startsWith("_")) {
      const [, what, p] = b.dataset.act.split("_");
      closeMenu();
      if (what === "re") connect(p);
      if (what === "off" && (await confirmBox(t("Disconnect the account? Queued videos will not upload until you connect it again."), t("Disconnect")))) api("/api/disconnect/" + p, {});
      return;
    }
    if (!e.target.closest("#menu") && !e.target.closest("#bQueue,#bMore,.acc")) closeMenu();
  }, true);
  window.addEventListener("message", e => { if (e.data === "oauth-done") setTimeout(() => { loadCreator(); loadYtLists(); }, 800); });
  document.addEventListener("keydown", e => {
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (e.key === "Escape") { closeMenu(); const m = $$(".modal-bg").pop(); if (m) return m.remove(); if (!typing) { sel.clear(); render(); } }
    if (typing || $(".modal-bg")) return;
    if (e.ctrlKey && e.key.toLowerCase() === "a") { e.preventDefault(); visibleItems().forEach(i => sel.add(i.id)); render(); }
    if (e.key === "Delete") act("remove");
    if (e.key === "F2") { e.preventDefault(); openRename(); }
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); moveSel(e.key === "ArrowUp" ? -1 : 1); }
    if (!e.altKey && !e.ctrlKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const vis = visibleItems();
      if (!vis.length) return;
      let i = vis.findIndex(x => x.id === anchor);
      i = Math.max(0, Math.min(vis.length - 1, i + (e.key === "ArrowUp" ? -1 : 1)));
      anchor = vis[i].id;
      if (e.shiftKey) sel.add(anchor); else sel = new Set([anchor]);
      render();
      const row = $(`.row[data-id="${anchor}"]`);
      if (row) row.scrollIntoView({ block: "nearest" });
    }
  });
  // files dropped from Explorer
  let dragDepth = 0;
  const isFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  window.addEventListener("dragenter", e => { if (isFiles(e)) { dragDepth++; $("#drop").classList.add("on"); } });
  window.addEventListener("dragleave", e => { if (isFiles(e) && --dragDepth <= 0) { dragDepth = 0; $("#drop").classList.remove("on"); } });
  window.addEventListener("dragover", e => { if (isFiles(e)) e.preventDefault(); });
  window.addEventListener("drop", e => {
    if (!isFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $("#drop").classList.remove("on");
    uploadDropped(e.dataTransfer.files);
  });
}

bindGlobal();
bindList();
(async () => {
  S = await api("/api/state?rev=-1");
  if (location.hash === "#demo" && S.items.length) sel = new Set([S.items[0].id]); // for screenshots
  applyStatic();
  render();
  makePosters();
  loadCreator();
  loadYtLists();
  poll();
})();
