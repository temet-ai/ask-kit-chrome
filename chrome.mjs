// A client for the person's own, signed-in Chrome, reached through the Claude in Chrome extension.
// The extension talks to a stdio MCP server that the claude binary ships (`claude --claude-in-chrome-mcp`,
// newline-delimited JSON-RPC). This module starts one such server per REPL, selects a browser itself (the
// local one unless the question names another), and wraps the server's tools as functions.
//
// Four checks. (1) The kit opens pages only in tabs it created and closes only those; it never reloads,
// navigates or closes a tab it did not open unless the caller asked for a change (`act`). (2) Everything that
// changes a page (click, type, keys, form fields, JavaScript, file upload, closing or navigating someone
// else's tab) needs `act`. (3) No alert, confirm or prompt dialog is ever triggered by the kit's own code.
// (4) The MCP server is killed when it stops answering, when it has been idle, and when the process ends.
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { offscreen } from "./offscreen.mjs";

const notInThisAsk = (what) => {
  throw new Error(`not in this ask: ${what} changes things, and the caller did not ask for a change (act: true), so nothing was done. Answer what you can, and say that this needs \`ask\` with act: true. Do not look for another way to do it.`);
};
const deny = (why) => {
  throw new Error(`not allowed: ${why}`);
};

const LINK_LOCAL = /^(169\.254\.|\[?fe80:|metadata\.google\.internal$)/i;
export function checkUrl(u) {
  let x;
  try { x = new URL(/^[a-z][a-z0-9+.-]*:/i.test(u) ? u : "https://" + u); } catch { deny(`"${u}" is not a URL`); }
  if (x.protocol !== "http:" && x.protocol !== "https:") deny(`only http and https pages are opened (got ${x.protocol}); chrome:, file:, javascript: and data: are not`);
  if (LINK_LOCAL.test(x.hostname)) deny("link-local and cloud metadata addresses are not opened");
  if (x.username || x.password) deny("a URL with a user name or password is not opened; credentials are never sent");
  return x.href;
}

const SECRET = /([?&#;](?:token|access_token|id_token|refresh_token|key|api_?key|secret|password|passwd|pwd|auth|authorization|sig|signature|session|sid|code|state)=)[^&#\s"'<>)]+/gi;
export const mask = (s) => String(s ?? "").replace(SECRET, "$1***");
const clip = (s, n) => (String(s ?? "").length > n ? String(s).slice(0, n) + "…" : String(s ?? ""));
const DIALOG = /(^|[^\w$.])(window\.)?(alert|confirm|prompt)\s*\(/;

// The kit's own report of the MCP server's reply: text items without the usage nags and the tab-context footer.
function readContent(res) {
  const items = res?.content ?? [];
  const texts = [], images = [];
  let tabContext = "";
  for (const it of items) {
    if (it.type === "image") { images.push(it); continue; }
    const t = String(it.text ?? "");
    if (t.startsWith("<system-reminder>")) continue;
    if (/^\s*Tab Context:/.test(t)) { tabContext = t; continue; }
    texts.push(t);
  }
  return { text: texts.join("\n").trim(), images, tabContext, isError: !!res?.isError };
}
function parseTabContext(t) {
  const tabs = [];
  for (const m of String(t).matchAll(/tabId (\d+): "((?:[^"\\]|\\.)*)" \("((?:[^"\\]|\\.)*)"\)/g)) tabs.push({ tabId: Number(m[1]), title: m[2], url: m[3] });
  return tabs;
}

let cleanerStarted = false;
export function make({ settings, act, cleaner = false }) {
  const canAct = !!act;
  const bin = () => {
    const b = settings?.CLAUDE_BIN;
    if (!b) throw new Error("CLAUDE_BIN is not set: no claude binary was found. Set CLAUDE_BIN to the claude executable.");
    return b;
  };
  const stateRoot = () => process.env.ASK_KIT_STATE || path.join(os.homedir(), ".local", "state", "ask-kit");
  const shotsDir = () => path.join(stateRoot(), "chrome-shots");
  const tabsFile = () => path.join(stateRoot(), "chrome-tabs.json");

  // ---- the MCP server -----------------------------------------------------------------------
  let proc = null, nextId = 0, buf = "", ready = null;
  const waiting = new Map();
  let selected = null;       // {deviceId, name, osPlatform, isLocal}
  let wanted = null;         // what the caller asked for (use())
  const SEEN = new Set();    // tabs whose console and network capture is attached
  const owned = new Set();   // tabs this kit created in this process
  const blank = new Set();   // owned tabs that are still empty
  const idle = new Map();    // tab -> timer
  let swept = false;

  function killServer(why) {
    const p = proc;
    proc = null; ready = null; selected = null; buf = "";
    for (const [, w] of waiting) w.reject(new Error(`the Chrome MCP server was stopped: ${why}`));
    waiting.clear();
    if (p) { try { p.kill("SIGKILL"); } catch { /* gone */ } }
  }
  // Where the desktop allows it, the windows this kit causes stay out of sight while it works (offscreen.mjs).
  const off = offscreen({ bin: settings?.HYPRCTL || "hyprctl" });
  const othersWork = () => readTabs().some((e) => e.pid !== process.pid && alive(e.pid));
  process.on("exit", () => {
    if (proc) { try { proc.kill("SIGKILL"); } catch { /* gone */ } }
    if (!othersWork()) off.releaseSync({ keep: strange > 0 });
  });

  function rpc(method, params, timeoutMs = 45_000) {
    if (!proc) throw new Error("no MCP server");
    const id = ++nextId;
    const p = proc;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); killServer(`${method} took more than ${Math.round(timeoutMs / 1000)} s`); reject(new Error(`the Chrome MCP server did not answer ${method} in ${Math.round(timeoutMs / 1000)} s and was stopped`)); }, timeoutMs);
      waiting.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  // Starts the MCP server and selects a browser. With launch false it only looks: Chrome is not opened when none is
  // connected, and nothing is selected then.
  async function server({ launch = true } = {}) {
    await connect();
    while (!selected) {
      const mine = !picking;
      picking ??= pickBrowser(launch).finally(() => { picking = null; });
      try { await picking; } catch (e) { killServer("no browser was selected"); throw e; }
      if (mine) return;
    }
  }
  let picking = null;
  async function connect() {
    if (proc && ready) { await ready; return; }
    const p = spawn(bin(), ["--claude-in-chrome-mcp"], { stdio: ["pipe", "pipe", "ignore"] });
    proc = p;
    p.on("error", (e) => { if (proc === p) killServer(`spawn failed: ${e.message}`); });
    p.on("exit", () => { if (proc === p) killServer("it exited"); });
    p.stdin.on("error", () => {});
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        const w = waiting.get(m.id);
        if (!w) continue;
        waiting.delete(m.id);
        if (m.error) w.reject(new Error(m.error.message ?? JSON.stringify(m.error))); else w.resolve(m.result);
      }
    });
    ready = (async () => {
      await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "ask-kit-chrome", version: "0.1.0" } }, 20_000);
      p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    })();
    try { await ready; } catch (e) { killServer("start failed"); throw e; }
  }

  // Raw call: returns {text, images, tabContext, isError}.
  async function call(name, args = {}, timeoutMs = 45_000) {
    await server();
    const res = await rpc("tools/call", { name, arguments: args }, timeoutMs);
    return readContent(res);
  }
  // A call that must work: an error reply throws with the server's words.
  async function ok(name, args, timeoutMs) {
    const r = await call(name, args, timeoutMs);
    if (r.isError) throw new Error(`${name}: ${mask(clip(r.text, 600))}`);
    return r;
  }

  // ---- browsers -----------------------------------------------------------------------------
  async function listRaw() {
    // list_connected_browsers must not go through server(): pickBrowser calls it while the server starts.
    const res = readContent(await rpc("tools/call", { name: "list_connected_browsers", arguments: {} }));
    try { return JSON.parse(res.text.slice(res.text.indexOf("["), res.text.lastIndexOf("]") + 1)); } catch { throw new Error(`list_connected_browsers gave no list: ${clip(res.text, 300)}`); }
  }
  function choose(list, spec) {
    if (spec && !/^local$/i.test(String(spec))) {
      const s = String(spec).toLowerCase();
      const hit = list.find((b) => b.deviceId === spec) || list.find((b) => String(b.name).toLowerCase() === s) ||
        list.find((b) => String(b.osPlatform).toLowerCase().includes(s) || (s === "mac" && /mac/i.test(b.osPlatform))) ||
        list.find((b) => String(b.name).toLowerCase().includes(s));
      if (!hit) throw new Error(`no connected browser matches "${spec}": ${list.map((b) => `${b.name} (${b.osPlatform})`).join(", ") || "none connected"}`);
      return hit;
    }
    return list.find((b) => b.isLocal);
  }
  async function pickBrowser(launch) {
    let list = await listRaw();
    let b = choose(list, wanted);
    if (!b && !launch) return;
    if (!b) {
      // No local Chrome is connected and the question did not name another: open the local Chrome (its profile for the
      // signed-in claude account) and wait for its extension to connect. Never fall back to another machine's browser.
      await off.hideNew("profile", async () => {
        await run(profileBin(), [], 20_000);
        const until = Date.now() + (Number(settings?.LOCAL_WAIT_MS) || 20_000);
        while (!b && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 1000));
          list = await listRaw();
          b = choose(list, wanted);
        }
      });
      if (!b) throw new Error(`no local Chrome connected: none of ${list.map((x) => `${x.name} (${x.osPlatform})`).join(", ") || "no browsers"} is on this machine, and running ${profileBin()} did not bring its Claude in Chrome extension online within ${Math.round((Number(settings?.LOCAL_WAIT_MS) || 20_000) / 1000)} s. Nothing was done on another machine's browser; name it in the question (for example "on the Mac") to use it.`);
    }
    const r = readContent(await rpc("tools/call", { name: "select_browser", arguments: { deviceId: b.deviceId } }));
    if (r.isError) throw new Error(`select_browser: ${clip(r.text, 300)}`);
    selected = b;
  }

  // ---- tabs ---------------------------------------------------------------------------------
  // Which tabs each REPL process opened, so a later process can close what a dead one left behind and never touches a live one's.
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
  const readTabs = () => { try { return JSON.parse(fs.readFileSync(tabsFile(), "utf8")).tabs ?? []; } catch { return []; } };
  const persist = () => {
    try {
      const keep = readTabs().filter((e) => e.pid !== process.pid && alive(e.pid));
      fs.mkdirSync(stateRoot(), { recursive: true });
      fs.writeFileSync(tabsFile(), JSON.stringify({ tabs: [...keep, ...[...owned].map((id) => ({ id, pid: process.pid }))] }));
    } catch { /* best effort */ }
  };
  // One cleaner per process, started with its first tab: it closes what this process leaves when it is killed (cleaner.mjs).
  function startCleaner() {
    if (cleaner || cleanerStarted) return;
    cleanerStarted = true;
    const { CLAUDE_BIN, CHROME_PROFILE_BIN, HYPRCTL } = settings ?? {};
    const job = JSON.stringify({ pid: process.pid, parent: process.ppid, settings: { CLAUDE_BIN, CHROME_PROFILE_BIN, HYPRCTL } });
    const p = spawn(process.execPath, [fileURLToPath(new URL("./cleaner.mjs", import.meta.url)), job], { detached: true, stdio: "ignore", cwd: os.tmpdir() });
    p.on("error", () => {}); p.unref();
  }
  const leftBy = (pid) => readTabs().some((e) => e.pid === pid);
  const own = (id, isBlank) => { startCleaner(); owned.add(id); if (isBlank) blank.add(id); persist(); touch(id); };
  const disown = (id) => { owned.delete(id); blank.delete(id); const t = idle.get(id); if (t) clearTimeout(t); idle.delete(id); persist(); };
  const touch = (id) => {
    if (!owned.has(id)) return;
    clearTimeout(idle.get(id));
    const t = setTimeout(() => { close(id).catch(() => {}); }, 10 * 60_000);
    t.unref?.();
    idle.set(id, t);
  };
  const requireOwned = (tab, what) => { if (!owned.has(tab)) deny(`tab ${tab} was not opened by this kit, so ${what} is not done to it without act`); };
  const needTab = (tab) => { if (!Number.isInteger(tab)) throw new Error("tab must be a tab id (a number from tabs() or open())"); return tab; };

  async function groupTabs(create) {
    const r = await call("tabs_context_mcp", create ? { createIfEmpty: true } : {});
    let j = null;
    try { j = JSON.parse(r.text.slice(r.text.indexOf("{"), r.text.lastIndexOf("}") + 1)); } catch { /* no group */ }
    return { raw: r, tabs: j?.availableTabs ?? [], selectedTabId: j?.selectedTabId, groupId: j?.tabGroupId };
  }
  // Close tabs an earlier, dead REPL of this kit opened and never closed.
  async function sweep() {
    if (swept) return; swept = true;
    const old = readTabs().filter((e) => e.pid !== process.pid && !alive(e.pid)).map((e) => e.id);
    if (!old.length) return;
    await withGroupLock(async () => {
      const g = await groupTabs(false);
      for (const t of g.tabs) if (old.includes(t.tabId) && !owned.has(t.tabId)) await closeOrPark(t.tabId).catch(() => {});
    });
    persist();
  }
  // Closing the group's last tab closes its window, and the next ask then opens a new window: the person sees Chrome
  // windows open and close on every question. So the last tab is parked on a blank page instead, and the next ask takes
  // it. If the blank page does not load, the tab is closed: a parked tab never keeps a signed-in page on screen. A
  // window the person cannot see is simply closed with its tab. Call this only while holding the group lock.
  const parkedFile = () => path.join(stateRoot(), "chrome-parked.json");
  const readParked = () => { try { return JSON.parse(fs.readFileSync(parkedFile(), "utf8")).id ?? null; } catch { return null; } };
  const writeParked = (id) => { try { fs.mkdirSync(stateRoot(), { recursive: true }); fs.writeFileSync(parkedFile(), JSON.stringify({ id })); } catch { /* best effort */ } };
  const BLANK = /^(about:blank|chrome:\/\/newtab\/?)$/;
  // The extension's navigate refuses about:blank ("Invalid URL"), so the page itself is sent there. Its beforeunload
  // handlers are cleared first, so leaving it never raises a "Leave site?" dialog.
  const TO_BLANK = "window.onbeforeunload = null; addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), true); location.replace('about:blank'); 'parked'";
  async function toBlank(id) {
    const r = await call("javascript_tool", { action: "javascript_exec", text: TO_BLANK, tabId: id }).catch((e) => ({ isError: true, text: e.message }));
    if (r.isError) return false;
    for (let i = 0; i < 15; i++) {
      const t = (await groupTabs(false)).tabs.find((x) => x.tabId === id);
      if (!t) return false;
      if (BLANK.test(String(t.url))) return true;
      await new Promise((res) => setTimeout(res, 200));
    }
    return false;
  }
  async function closeOrPark(id) {
    const g = await groupTabs(false);
    const last = g.tabs.length <= 1 && g.tabs.some((t) => t.tabId === id);
    if (last && selected?.isLocal && (await off.hidden("claude")).length) {
      const r = await call("tabs_close_mcp", { tabId: id });
      await off.release();
      return r;
    }
    if (last && (await toBlank(id))) {
      writeParked(id);
      return { isError: false, text: "parked: the Claude group's last tab is kept on a blank page so its window stays open" };
    }
    return call("tabs_close_mcp", { tabId: id });
  }
  // The parked tab is taken only while it is still blank (the person may have used it since) and no live ask owns it
  // (Chrome numbers tabs afresh after a restart, so an old parked id can name someone else's tab).
  function takeParked(g) {
    const id = readParked();
    if (id == null) return null;
    const t = g.tabs.find((x) => x.tabId === id);
    const ownedElsewhere = readTabs().some((e) => e.id === id && e.pid !== process.pid && alive(e.pid));
    writeParked(null);
    return t && BLANK.test(String(t.url)) && !ownedElsewhere && !owned.has(id) ? id : null;
  }
  // Creating the Claude tab group is done by one process at a time: two asks that both see "no group" would both call
  // createIfEmpty, and the second gets the first one's empty tab back and must not take it for its own.
  async function withGroupLock(fn) {
    const lock = path.join(stateRoot(), "chrome-group.lock");
    fs.mkdirSync(stateRoot(), { recursive: true });
    const until = Date.now() + 40_000;
    for (;;) {
      try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); break; } catch {
        let holder = 0; try { holder = Number(fs.readFileSync(lock, "utf8")); } catch { /* released */ }
        if (holder && !alive(holder)) { try { fs.unlinkSync(lock); } catch { /* raced */ } continue; }
        if (Date.now() > until) { try { fs.unlinkSync(lock); } catch { /* raced */ } continue; }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    try { return await fn(); } finally { try { fs.unlinkSync(lock); } catch { /* gone */ } }
  }
  async function newTab() {
    await server();
    await sweep();
    for (const id of blank) return id;
    const id = await withGroupLock(newTabLocked);
    if (selected?.isLocal && (await off.hidden("claude")).length) watchForLinks();
    return id;
  }
  // Chrome opens a link the person clicks in its newest window, and that is the hidden one while an ask runs. So when the
  // hidden window shows, twice in a row, a page that is no tab of the Claude group, it comes on their screen.
  let watcher = null, strange = 0;
  function watchForLinks() {
    if (watcher) return;
    const plain = (s) => String(s ?? "").replace(/ - (Google Chrome|Chromium)$/, "").replace(/^https?:\/\//, "").replace(/\/$/, "");
    let known = null, busy = false;
    strange = 0;
    const end = () => { clearInterval(watcher); watcher = null; strange = 0; };
    watcher = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const [w] = await off.hidden("claude");
        if (!w || !proc) return end();
        if (w.title === known) { strange = 0; return; }
        const g = await groupTabs(false);
        if (!g.tabs.length || g.tabs.some((t) => [t.title, t.url].map(plain).includes(plain(w.title)))) { known = w.title; strange = 0; return; }
        if (++strange > 1) { end(); await off.show(); }
      } catch { /* the next round looks again */ } finally { busy = false; }
    }, 1000);
    watcher.unref?.();
  }
  async function newTabLocked() {
    const g = await groupTabs(false);
    const parked = takeParked(g);
    if (parked != null) { own(parked, true); return parked; }
    if (!g.tabs.length) {
      // no group yet: this creates one in a new window with one empty tab, which is the kit's own
      const c = selected?.isLocal ? await off.hideNew("claude", () => groupTabs(true)) : await groupTabs(true);
      await off.dropLaunched();
      const t = c.tabs[0];
      if (!t) throw new Error(`could not create a tab group: ${clip(c.raw.text, 300)}`);
      own(t.tabId, true);
      return t.tabId;
    }
    const r = await ok("tabs_create_mcp", {});
    const id = Number(/Tab ID:\s*(\d+)/.exec(r.text)?.[1]);
    if (!id) throw new Error(`tabs_create_mcp gave no tab id: ${clip(r.text, 300)}`);
    own(id, true);
    return id;
  }

  const shape = (t) => ({ tabId: t.tabId, title: clip(t.title, 200), url: mask(clip(t.url, 400)), kitTab: owned.has(t.tabId) });

  // ---- the functions ------------------------------------------------------------------------
  async function use(spec) { wanted = spec || null; if (proc) killServer("browser changed"); await server({ launch: false }); return { selected }; }
  async function browsers() {
    await server({ launch: false });
    return { selected, browsers: (await listRaw()).map(({ deviceId, name, osPlatform, isLocal }) => ({ deviceId, name, osPlatform, isLocal, selected: deviceId === selected?.deviceId })) };
  }
  async function tabs() {
    await server({ launch: false });
    if (!selected) return { tabs: [], note: "No Chrome is connected on this machine, so Claude has no tabs open here. Chrome was not opened to look." };
    await sweep();
    const g = await groupTabs(false);
    return {
      browser: selected?.name, platform: selected?.osPlatform,
      tabs: g.tabs.map(shape),
      note: "Only the tabs in Chrome's Claude tab group are visible to this kit, not every tab of the browser. tabs with kitTab: true were opened by this kit.",
    };
  }
  async function open(url, o = {}) {
    const href = checkUrl(url);
    const id = await newTab();
    try {
      if (o.capture) { SEEN.add(id); await call("read_console_messages", { tabId: id, pattern: ".", limit: 1 }, 90_000); await call("read_network_requests", { tabId: id, limit: 1 }, 90_000); }
      const nav = await ok("navigate", { url: href, tabId: id }, 60_000);
      blank.delete(id); touch(id);
      const now = parseTabContext(nav.tabContext).find((t) => t.tabId === id);
      const out = { tabId: id, requested: mask(href), finalUrl: mask(now?.url ?? href), title: now?.title, navigated: mask(nav.text.slice(0, 200)) };
      if (o.text !== false) {
        const t = await call("get_page_text", { tabId: id, max_chars: Math.min(Number(o.textLimit) || 6000, 50_000) }, 60_000);
        const m = /^Title:\s*(.*)\nURL:\s*(.*)\n(?:Source element:.*\n)?---\n?/.exec(t.text);
        out.title = m?.[1] ?? out.title;
        out.pageUrl = m ? mask(m[2]) : undefined;
        out.text = mask(m ? t.text.slice(m[0].length) : t.text);
        if (t.isError) out.textError = clip(t.text, 300);
      }
      return out;
    } catch (e) { await close(id).catch(() => {}); throw e; }
  }
  async function go(tab, url) {
    needTab(tab);
    if (!owned.has(tab) && !canAct) notInThisAsk(`navigating tab ${tab}, which this kit did not open`);
    const href = checkUrl(url);
    const r = await ok("navigate", { url: href, tabId: tab }, 60_000);
    blank.delete(tab); touch(tab);
    return { tabId: tab, finalUrl: mask(parseTabContext(r.tabContext).find((t) => t.tabId === tab)?.url ?? href) };
  }
  async function text(tab, o = {}) {
    needTab(tab); touch(tab);
    const r = await call("get_page_text", { tabId: tab, max_chars: Math.min(Number(o.limit) || 6000, 50_000) }, 60_000);
    // a canvas or image-only page has no text: that is an answer, not a failure that loses the rest of the cell
    if (r.isError && /no text content found/i.test(r.text)) return { tabId: tab, text: "", note: clip(r.text, 300) };
    if (r.isError) throw new Error(`get_page_text: ${mask(clip(r.text, 600))}`);
    return { tabId: tab, text: mask(r.text) };
  }
  async function tree(tab, o = {}) {
    needTab(tab); touch(tab);
    const args = { tabId: tab, filter: o.filter === "all" ? "all" : "interactive", max_chars: Math.min(Number(o.limit) || 8000, 50_000) };
    if (o.depth) args.depth = Number(o.depth);
    if (o.ref) args.ref_id = String(o.ref);
    const r = await ok("read_page", args, 60_000);
    return { tabId: tab, tree: mask(r.text) };
  }
  async function find(tab, query) {
    needTab(tab); touch(tab);
    const r = await call("find", { tabId: tab, query: String(query) }, 60_000);
    // nothing matching is an answer: return it empty instead of throwing away the rest of the cell
    if (r.isError && /no matching elements/i.test(r.text)) return { tabId: tab, query, result: "", note: clip(r.text, 300) };
    if (r.isError) throw new Error(`find: ${mask(clip(r.text, 600))}`);
    return { tabId: tab, query, result: mask(r.text) };
  }
  async function saveImage(r, tag) {
    const img = r.images[0];
    if (!img) throw new Error(`no image came back: ${clip(r.text, 300)}`);
    fs.mkdirSync(shotsDir(), { recursive: true });
    const ext = /png/i.test(img.mimeType ?? "") ? "png" : "jpg";
    const file = path.join(shotsDir(), `${tag}-${Date.now()}.${ext}`);
    fs.writeFileSync(file, Buffer.from(img.data, "base64"));
    return { path: file, info: /Successfully captured[^\n]*/.exec(r.text)?.[0] };
  }
  async function screenshot(tab, o = {}) {
    needTab(tab); touch(tab);
    const args = { action: "screenshot", tabId: tab };
    if (o.scale) args.scale = Math.max(0.1, Math.min(Number(o.scale), 1));
    const r = await ok("computer", args, 60_000);
    return { tabId: tab, ...(await saveImage(r, "shot")), note: "the image is a file: look at it with view(path)" };
  }
  async function zoom(tab, region, o = {}) {
    needTab(tab); touch(tab);
    if (!Array.isArray(region) || region.length !== 4) throw new Error("region is [x0, y0, x1, y1] in viewport pixels");
    const args = { action: "zoom", tabId: tab, region: region.map(Number) };
    if (o.scale) args.scale = Math.max(0.1, Math.min(Number(o.scale), 1));
    const r = await ok("computer", args, 60_000);
    return { tabId: tab, ...(await saveImage(r, "zoom")) };
  }
  async function attach(tab, reload) {
    if (SEEN.has(tab)) return;
    SEEN.add(tab);
    await call("read_console_messages", { tabId: tab, pattern: ".", limit: 1 }, 90_000);
    await call("read_network_requests", { tabId: tab, limit: 1 }, 90_000);
    if (reload) {
      const t = (await groupTabs(false)).tabs.find((x) => x.tabId === tab);
      if (t?.url && /^https?:/.test(t.url)) await ok("navigate", { url: t.url, tabId: tab }, 60_000);
    }
  }
  const note = "Console and network capture start when first requested for a tab; pass reload: true on a tab this kit opened to load the page again so its load is captured.";
  async function consoleMessages(tab, o = {}) {
    needTab(tab); touch(tab);
    const first = !SEEN.has(tab);
    if (o.reload) { if (!owned.has(tab) && !canAct) notInThisAsk(`reloading tab ${tab}, which this kit did not open`); await attach(tab, true); } else await attach(tab, false);
    const args = { tabId: tab, pattern: o.pattern || ".", limit: Math.min(Number(o.limit) || 50, 500) };
    if (o.onlyErrors) args.onlyErrors = true;
    const r = await ok("read_console_messages", args, 60_000);
    return { tabId: tab, messages: mask(clip(r.text, 12_000)), ...(first && !o.reload ? { note } : {}) };
  }
  async function network(tab, o = {}) {
    needTab(tab); touch(tab);
    const first = !SEEN.has(tab);
    if (o.reload) { if (!owned.has(tab) && !canAct) notInThisAsk(`reloading tab ${tab}, which this kit did not open`); await attach(tab, true); } else await attach(tab, false);
    const args = { tabId: tab, limit: Math.min(Number(o.limit) || 50, 500) };
    if (o.urlPattern) args.urlPattern = String(o.urlPattern);
    const r = await ok("read_network_requests", args, 60_000);
    return { tabId: tab, requests: mask(clip(r.text, 12_000)), ...(first && !o.reload ? { note } : {}) };
  }
  async function close(tab) {
    needTab(tab);
    if (!owned.has(tab)) deny(`tab ${tab} was not opened by this kit; closing it needs closeOther with act`);
    disown(tab); SEEN.delete(tab);
    const r = await withGroupLock(() => closeOrPark(tab));
    return { tabId: tab, closed: !r.isError, said: clip(r.text, 200) };
  }
  async function closeAll() {
    const ids = [...owned], out = [];
    for (const id of ids) out.push(await close(id).catch((e) => ({ tabId: id, closed: false, said: e.message })));
    return { closed: out };
  }
  // Hands a tab over to the person: its window comes on their screen and closeAll() leaves the tab open.
  async function show(tab) {
    needTab(tab);
    if (!owned.has(tab)) deny(`tab ${tab} was not opened by this kit`);
    disown(tab);
    if (selected?.isLocal) await off.show();
    return { tabId: tab, shown: true };
  }
  async function stop() { clearInterval(watcher); watcher = null; for (const [, t] of idle) clearTimeout(t); idle.clear(); killServer("stopped by the kit"); return { stopped: true }; }

  // Scrolling, hovering and waiting on a page the kit opened are reads; on any other tab they need act.
  async function pointer(tab, action, o) {
    needTab(tab); touch(tab);
    if (!owned.has(tab) && !canAct) notInThisAsk(`${action} on tab ${tab}, which this kit did not open`);
    const r = await ok("computer", { action, tabId: tab, ...o }, 60_000);
    return { tabId: tab, did: action, said: clip(r.text, 300) };
  }
  const xy = (t) => (t?.ref ? { ref: String(t.ref) } : Array.isArray(t?.coordinate) ? { coordinate: t.coordinate.map(Number) } : t?.x != null ? { coordinate: [Number(t.x), Number(t.y)] } : deny("a target is {ref: \"ref_3\"} or {x, y} in viewport pixels"));
  const scroll = (tab, o = {}) => pointer(tab, "scroll", { coordinate: o.at ? o.at.map(Number) : [400, 400], scroll_direction: o.direction || "down", scroll_amount: Math.max(1, Math.min(Number(o.amount) || 3, 10)) });
  const hover = (tab, target) => pointer(tab, "hover", xy(target));
  const scrollTo = (tab, ref) => pointer(tab, "scroll_to", { ref: String(ref) });
  const wait = (tab, seconds) => pointer(tab, "wait", { duration: Math.max(0, Math.min(Number(seconds) || 1, 10)) });

  // ---- actions: everything below needs act --------------------------------------------------
  const needAct = (what) => { if (!canAct) notInThisAsk(what); };
  async function click(tab, target, o = {}) {
    needAct(`clicking on tab ${tab}`); needTab(tab); touch(tab);
    const action = { left: "left_click", right: "right_click", double: "double_click", triple: "triple_click" }[o.button || "left"];
    if (!action) deny(`button must be left, right, double or triple`);
    const args = { action, tabId: tab, ...xy(target) };
    if (o.modifiers) args.modifiers = String(o.modifiers);
    const r = await ok("computer", args, 60_000);
    return { tabId: tab, did: action, said: clip(r.text, 300) };
  }
  async function drag(tab, from, to) {
    needAct(`dragging on tab ${tab}`); needTab(tab); touch(tab);
    const r = await ok("computer", { action: "left_click_drag", tabId: tab, start_coordinate: xy(from).coordinate, coordinate: xy(to).coordinate }, 60_000);
    return { tabId: tab, did: "left_click_drag", said: clip(r.text, 300) };
  }
  async function type(tab, s) {
    needAct(`typing on tab ${tab}`); needTab(tab); touch(tab);
    const r = await ok("computer", { action: "type", tabId: tab, text: String(s) }, 60_000);
    return { tabId: tab, did: "type", said: clip(r.text, 300) };
  }
  async function key(tab, keys, o = {}) {
    needAct(`pressing keys on tab ${tab}`); needTab(tab); touch(tab);
    const args = { action: "key", tabId: tab, text: String(keys) };
    if (o.repeat) args.repeat = Math.max(1, Math.min(Number(o.repeat), 100));
    const r = await ok("computer", args, 60_000);
    return { tabId: tab, did: "key", said: clip(r.text, 300) };
  }
  async function formInput(tab, ref, value) {
    needAct(`setting a form field on tab ${tab}`); needTab(tab); touch(tab);
    const r = await ok("form_input", { tabId: tab, ref: String(ref), value }, 60_000);
    return { tabId: tab, ref, said: clip(r.text, 300) };
  }
  async function js(tab, code) {
    needAct(`running JavaScript in tab ${tab}`); needTab(tab); touch(tab);
    if (DIALOG.test(String(code))) deny("code that calls alert, confirm or prompt is not run: those dialogs block the page and the browser");
    const r = await ok("javascript_tool", { action: "javascript_exec", text: String(code), tabId: tab }, 60_000);
    return { tabId: tab, result: mask(clip(r.text, 12_000)) };
  }
  async function upload(tab, ref, paths) {
    needAct(`uploading files to tab ${tab}`); needTab(tab); touch(tab);
    const list = (Array.isArray(paths) ? paths : [paths]).map((p) => path.resolve(String(p)));
    for (const p of list) if (!fs.existsSync(p)) throw new Error(`${p} does not exist`);
    const r = await ok("file_upload", { tabId: tab, ref: String(ref), paths: list }, 60_000);
    return { tabId: tab, said: clip(r.text, 300) };
  }
  async function uploadImage(tab, imageId, target) {
    needAct(`uploading an image to tab ${tab}`); needTab(tab); touch(tab);
    const r = await ok("upload_image", { tabId: tab, imageId: String(imageId), ...xy(target) }, 60_000);
    return { tabId: tab, said: clip(r.text, 300) };
  }
  async function closeOther(tab) {
    needAct(`closing tab ${tab}, which this kit did not open`); needTab(tab);
    if (owned.has(tab)) return close(tab);
    const r = await call("tabs_close_mcp", { tabId: tab });
    return { tabId: tab, closed: !r.isError, said: clip(r.text, 200) };
  }
  const navigateOther = (tab, url) => go(tab, url);

  // ---- Chrome profiles ----------------------------------------------------------------------
  function run(file, args, ms = 15_000) {
    return new Promise((resolve) => execFile(file, args, { timeout: ms }, (err, out, errOut) => resolve({ code: err ? (err.code ?? 1) : 0, out: String(out ?? ""), err: String(errOut ?? "") })));
  }
  const profileBin = () => settings?.CHROME_PROFILE_BIN || "chrome-profile";
  // The live mapping of profile to account, as the helper prints it. Read at run time; the kit stores none.
  async function profiles() {
    const r = await run(profileBin(), ["list"]);
    if (r.code !== 0) throw new Error(`chrome-profile list failed: ${clip(r.err || r.out, 300)}`);
    return { text: r.out.trim() };
  }
  // Whether Chrome has a window of that account's profile open now: the helper gives the profile's folder, and Chrome's own
  // Local State lists the folders of the open profiles.
  async function profileIsOpen(account) {
    const want = String(account).toLowerCase();
    const line = (await profiles().then((r) => r.text, () => "")).split("\n").find((l) => l.toLowerCase().split(/\s+/).includes(want));
    const dir = /^(Default|Profile \d+)\b/.exec(line ?? "")?.[1];
    if (!dir) return false;
    const root = settings?.CHROME_USER_DIR || (process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support", "Google", "Chrome") : path.join(os.homedir(), ".config", "google-chrome"));
    try { return JSON.parse(fs.readFileSync(path.join(root, "Local State"), "utf8")).profile.last_active_profiles.includes(dir); } catch { return false; }
  }
  // Opens that account's Chrome profile (a window on the person's screen) and says which browsers are connected after. A
  // profile that is already open and connected is left as it is. The helper is never given a page to open: that tab would
  // not be the kit's, so nothing would ever close it.
  async function openProfile(account) {
    if (!account || /^-/.test(String(account))) deny("name an account (an email address) as listed by profiles()");
    const ids = (l) => new Set(l.map((b) => b.deviceId));
    let connected = await browsers().then((x) => x.browsers, () => []);
    if (connected.some((b) => b.isLocal) && (await profileIsOpen(account)))
      return { opened: false, said: "", connected, newBrowser: null, note: "that profile is already open, so no window was opened: open the page with open(url) and confirm the account it shows" };
    const before = ids(connected);
    const waitMs = Number(settings?.LOCAL_WAIT_MS) || 20_000;
    let r, added;
    await off.hideNew("profile", async () => {
      r = await run(profileBin(), [String(account)], 20_000);
      if (r.code !== 0) throw new Error(`chrome-profile ${account} failed: ${clip(r.err || r.out, 300)}`);
      // the profile's extension takes a few seconds to connect: wait for a new browser here, the REPL has no timers
      const until = Date.now() + waitMs;
      do {
        await new Promise((res) => setTimeout(res, 1000));
        connected = await browsers().then((x) => x.browsers, () => connected);
        added = connected.find((b) => !before.has(b.deviceId));
      } while (!added && Date.now() < until);
    });
    const out = { opened: true, said: clip(r.out.trim(), 300), connected, newBrowser: added ?? null };
    if (!added) out.note = `no new browser connected within ${Math.round(waitMs / 1000)} s: the profile was already connected, or its Claude in Chrome extension is signed in to another Claude account (the person must switch it)`;
    return out;
  }

  return {
    info: () => ({ claudeBin: settings?.CLAUDE_BIN, chromeProfile: profileBin(), selected, ownedTabs: [...owned], shotsFolder: shotsDir(), act: canAct }),
    use, browsers, tabs, open, go, text, tree, find, screenshot, zoom,
    console: consoleMessages, network, scroll, hover, scrollTo, wait, close, closeAll, show, stop,
    profiles, openProfile, isLocal: (u) => { try { return /^(localhost|127(\.\d+){3}|\[?::1\]?)$/.test(new URL(u).hostname); } catch { return false; } },
    click, drag, type, key, formInput, js, upload, uploadImage, closeOther, navigateOther,
    ...(cleaner ? { leftBy, othersWork } : {}),
  };
}
