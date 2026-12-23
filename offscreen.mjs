// Keeps the window the Claude in Chrome extension makes out of the person's sight, on Hyprland with a Lua config.
// The extension always makes a new window for its tab group. A window on a hidden workspace stops drawing, and then
// screenshots hang, so the window is floated and pinned past the bottom right corner of the lowest monitor with one
// pixel left on it: it keeps drawing, takes no focus and is not seen. Anywhere else `ready()` is false and the kit
// leaves windows where they open.
import { execFile, execFileSync } from "node:child_process";

const SIZE = [1440, 1000];

export function offscreen({ bin = "hyprctl" }) {
  // a server started outside the desktop session has no instance signature: the first running Hyprland is the person's
  const flags = process.env.HYPRLAND_INSTANCE_SIGNATURE ? [] : ["-i", "0"];
  const ctl = (...args) => new Promise((resolve) => execFile(bin, [...flags, ...args], { timeout: 5000 }, (err, out) => resolve(err ? "" : String(out).trim())));
  const json = async (what) => { try { return JSON.parse(await ctl(what, "-j")); } catch { return []; } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Hidden windows carry a Hyprland tag, so an ask that died leaves nothing the next one cannot find.
  const TAG = "ask-kit-";
  const kindOf = (c) => (c.tags ?? []).find((t) => t.startsWith(TAG))?.slice(TAG.length).replace(/\*$/, "");
  const pick = (clients, kind) => clients.filter((c) => (kind ? kindOf(c) === kind : kindOf(c))).map((c) => ({ address: c.address, title: c.title, kind: kindOf(c) }));
  const unhook = "if ask_kit_chrome_hook then ask_kit_chrome_hook:remove() ask_kit_chrome_hook = nil end";
  let can = null;

  async function ready() {
    if (can === null) can = process.platform === "linux" && (await ctl("eval", unhook)) === "ok" && (await json("monitors")).length > 0;
    return can;
  }
  async function corner() {
    const m = (await json("monitors")).map((o) => {
      const [w, h] = o.transform % 2 ? [o.height, o.width] : [o.width, o.height];
      return { right: o.x + Math.floor(w / o.scale), bottom: o.y + Math.floor(h / o.scale) };
    }).sort((a, b) => b.bottom - a.bottom || b.right - a.right)[0];
    return [m.right - 1, m.bottom - 1];
  }
  // The hidden windows open now: kind "claude" holds the tab group, "profile" is one the kit opened to reach a browser.
  const hidden = async (kind) => pick(await json("clients"), kind);

  // Runs fn, and hides the first new empty Chrome window that opens meanwhile, before it is drawn. Only a window titled
  // "New Tab" is taken: a permission prompt or a restored window of the person's stays where it opens.
  async function hideNew(kind, fn) {
    if (!(await ready())) return fn();
    const [x, y] = await corner(), before = new Set((await hidden(kind)).map((w) => w.address));
    // It must never become the active window, or typing would go into it: focus is refused as soon as it exists, and
    // given back if it does not qualify.
    await ctl("eval", `${unhook}
      local stop, refused = os.time() + 30, {}
      local function mine(w) return w and (w.class == "google-chrome" or w.class == "chromium") end
      local function focusable(w, on) hl.dispatch(hl.dsp.window.set_prop({ window = "address:" .. w.address, prop = "no_focus", value = on and "0" or "1" })) end
      local early = hl.on("window.open_early", function(w)
        if os.time() <= stop and mine(w) then refused[w.address] = true focusable(w, false) end
      end)
      local open = hl.on("window.open", function(w)
        if os.time() > stop then ${unhook} return end
        if not mine(w) then return end
        if not w.title:find("^New Tab") then if refused[w.address] then focusable(w, true) end return end
        ${unhook}
        local a = "address:" .. w.address
        focusable(w, false)
        hl.dispatch(hl.dsp.window.float({ action = "on", window = a }))
        hl.dispatch(hl.dsp.window.resize({ x = ${SIZE[0]}, y = ${SIZE[1]}, window = a }))
        hl.dispatch(hl.dsp.window.move({ x = ${x}, y = ${y}, window = a }))
        hl.dispatch(hl.dsp.window.pin({ action = "on", window = a }))
        hl.dispatch(hl.dsp.window.tag({ tag = "+${TAG}${kind}", window = a }))
      end)
      ask_kit_chrome_hook = { remove = function() early:remove() open:remove() end }`);
    try {
      const r = await fn();
      for (let i = 0; i < 10 && !(await hidden(kind)).some((w) => !before.has(w.address)); i++) await sleep(150);
      return r;
    } finally { await ctl("eval", unhook); }
  }

  const showLua = ({ address, kind }, ws) => `local a = "address:${address}"
    hl.dispatch(hl.dsp.window.tag({ tag = "-${TAG}${kind}", window = a }))
    hl.dispatch(hl.dsp.window.set_prop({ window = a, prop = "no_focus", value = "0" }))
    hl.dispatch(hl.dsp.window.pin({ action = "off", window = a }))
    hl.dispatch(hl.dsp.window.float({ action = "off", window = a }))
    hl.dispatch(hl.dsp.window.move({ workspace = "${ws}", follow = false, window = a }))`;
  const closeLua = ({ address }) => `hl.dsp.window.close({ window = "address:${address}" })`;
  // Puts the hidden windows on the workspace the person is on, as ordinary windows.
  async function show() {
    const list = await hidden(), ws = (await json("activeworkspace")).name;
    for (const w of list) await ctl("eval", showLua(w, ws));
    return list.length;
  }
  // Closes the profile window the kit had to open to reach the browser, once the Claude window exists. If it no longer
  // shows an empty tab, a page of the person's opened in it: it is shown instead.
  const dropLaunched = async () => dropEmpty(await hidden("profile"));
  async function dropEmpty(list) {
    for (const w of list) {
      if (/^New Tab/.test(w.title)) await ctl("dispatch", closeLua(w));
      else await ctl("eval", showLua(w, (await json("activeworkspace")).name));
    }
  }
  // After the last Claude tab closed, its window closes too. When it was the profile's only window, Chrome keeps it with an
  // empty tab: it is closed here. Any other page in it is the person's (a link they opened meanwhile lands in the newest
  // window), so it is shown.
  async function release() {
    await dropLaunched();
    for (let i = 0; i < 10 && (await hidden()).length; i++) await sleep(150);
    await dropEmpty(await hidden());
  }
  // At process exit, where nothing asynchronous runs any more. Tabs the ask forgot go with their window; one it meant for
  // the person was shown before. keep: the window holds a page of the person's, so it is shown.
  function releaseSync({ keep = false } = {}) {
    if (!can) return;
    const sync = (...args) => execFileSync(bin, [...flags, ...args], { timeout: 3000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    try {
      const list = pick(JSON.parse(sync("clients", "-j")));
      if (!list.length) return;
      const ws = JSON.parse(sync("activeworkspace", "-j")).name;
      for (const w of list) if (w.kind === "profile" ? /^New Tab/.test(w.title) : !keep) sync("dispatch", closeLua(w)); else sync("eval", showLua(w, ws));
    } catch { /* the desktop is gone */ }
  }
  return { ready, hideNew, hidden, show, dropLaunched, release, releaseSync };
}
