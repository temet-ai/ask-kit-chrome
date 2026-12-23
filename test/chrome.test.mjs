// Offline tests against a fake `claude --claude-in-chrome-mcp` server (test/fake-claude.mjs). No browser, no network.
// Run: node --test test/
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkUrl, make, mask } from "../chrome.mjs";

const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-claude.mjs");
let state, log;
const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const names = () => calls().map((c) => c.name);
const kit = (act = false, extra = {}) => make({ settings: { CLAUDE_BIN: FAKE, CHROME_PROFILE_BIN: "false", HYPRCTL: "false", ...extra }, act });

before(() => {
  state = fs.mkdtempSync(path.join(os.tmpdir(), "ask-kit-chrome-test-"));
  log = path.join(state, "calls.jsonl");
  process.env.ASK_KIT_STATE = state;
  process.env.FAKE_LOG = log;
  process.env.FAKE_STATE = path.join(state, "chrome-group.json");
});
after(() => fs.rmSync(state, { recursive: true, force: true }));

test("it selects the local browser itself, before any action", async () => {
  const k = kit();
  const r = await k.browsers();
  assert.equal(r.selected.name, "Browser 1");
  assert.deepEqual(r.browsers.map((b) => [b.name, b.selected]), [["Browser 1", true], ["Browser 2", false]]);
  assert.ok(names().includes("select_browser"));
  await k.stop();
});

test("a question naming the Mac gets the macOS browser", async () => {
  const k = kit();
  const r = await k.use("mac");
  assert.equal(r.selected.osPlatform, "macOS");
  await k.stop();
});

test("a name that matches nothing says what is connected", async () => {
  const k = kit();
  await assert.rejects(k.use("windows"), /no connected browser matches "windows".*Browser 1/);
  await k.stop();
});

test("open creates a group, reuses its empty tab, reads the page and masks tokens in URLs", async () => {
  const k = kit();
  const r = await k.open("https://example.com");
  assert.equal(r.title, "Example Domain");
  assert.match(r.text, /documentation examples/);
  assert.equal(r.finalUrl, "https://example.com/");
  assert.equal(names().filter((n) => n === "tabs_create_mcp").length, 0, "the group's own empty tab is reused");
  const t = await k.tabs();
  assert.equal(t.tabs.length, 1);
  assert.equal(t.tabs[0].kitTab, true);
  const s = await k.open("https://secret.invalid/?token=abc123&x=1");
  assert.ok(!JSON.stringify(s).includes("abc123"), JSON.stringify(s));
  assert.match(s.finalUrl, /token=\*\*\*/);
  const closed = await k.closeAll();
  assert.equal(closed.closed.every((c) => c.closed), true);
  assert.deepEqual((await k.tabs()).tabs.map((t) => [t.url, t.kitTab]), [["about:blank", false]], "the last tab is parked, not closed");
  await k.stop();
});

test("only http and https URLs without credentials are opened", () => {
  for (const bad of ["chrome://settings", "file:///etc/passwd", "javascript:alert(1)", "https://u:p@example.com/", "http://169.254.169.254/latest"]) assert.throws(() => checkUrl(bad), /not allowed/, bad);
  assert.equal(checkUrl("example.com"), "https://example.com/");
  assert.equal(mask("https://x/?code=1&a=b"), "https://x/?code=***&a=b");
});

test("it never closes or navigates a tab it did not open", async () => {
  const a = kit();
  await a.open("https://example.com");
  const other = kit();                       // a second REPL: sees the group, owns nothing
  const [t] = (await other.tabs()).tabs;
  assert.equal(t.kitTab, false);
  await assert.rejects(other.close(t.tabId), /was not opened by this kit/);
  await assert.rejects(other.go(t.tabId, "https://example.com/"), /not in this ask/);
  await assert.rejects(other.closeOther(t.tabId), /not in this ask/);
  await assert.rejects(other.scroll(t.tabId), /not in this ask/);
  await a.closeAll();
  await a.stop(); await other.stop();
});

test("acting functions need act and run with it", async () => {
  const k = kit(false);
  const { tabId } = await k.open("https://example.com");
  const start = calls().length;
  for (const f of [() => k.click(tabId, { x: 1, y: 2 }), () => k.type(tabId, "x"), () => k.key(tabId, "Enter"), () => k.formInput(tabId, "ref_1", "v"), () => k.js(tabId, "1"), () => k.upload(tabId, "ref_1", ["/etc/hostname"]), () => k.uploadImage(tabId, "ss_1", { x: 1, y: 1 })])
    await assert.rejects(f(), /not in this ask/);
  assert.ok(!calls().slice(start).some((c) => ["form_input", "javascript_tool", "file_upload", "upload_image"].includes(c.name)));
  await k.closeAll(); await k.stop();

  const a = kit(true);
  const t = (await a.open("https://example.com")).tabId;
  assert.match((await a.click(t, { ref: "ref_2" })).did, /left_click/);
  assert.equal((await a.js(t, "document.title")).result, "ran: document.title");
  assert.match((await a.formInput(t, "ref_1", "v")).said, /ok/);
  await assert.rejects(a.js(t, "alert('x')"), /alert, confirm or prompt/);
  await assert.rejects(a.js(t, "if (window.confirm ('sure')) 1"), /alert, confirm or prompt/);
  assert.equal((await a.js(t, "document.title.indexOf('alerting')")).result.startsWith("ran"), true);
  await a.closeAll(); await a.stop();
});

test("a screenshot is saved to a file and only the path comes back", async () => {
  const k = kit();
  const { tabId } = await k.open("https://example.com");
  const s = await k.screenshot(tabId, { scale: 0.5 });
  assert.ok(s.path.startsWith(path.join(state, "chrome-shots")));
  assert.equal(fs.readFileSync(s.path, "utf8"), "PNGDATA");
  assert.ok(!JSON.stringify(s).includes("UE5HREFUQQ"));
  await k.closeAll(); await k.stop();
});

test("console and network attach on first use, and reload only a kit tab", async () => {
  const k = kit();
  const { tabId } = await k.open("https://example.com");
  const c = await k.console(tabId, { pattern: "error", onlyErrors: true });
  assert.match(c.messages, /No console messages/);
  assert.match(c.note, /pass reload: true/);
  const before = names().filter((n) => n === "navigate").length;
  const n = await k.network(tabId, { urlPattern: "example", reload: true });
  assert.match(n.requests, /statusCode: 200/);
  assert.equal(names().filter((x) => x === "navigate").length, before, "already attached, so no second reload");
  const other = kit();
  const [t] = (await other.tabs()).tabs;
  await assert.rejects(other.console(t.tabId, { reload: true }), /not in this ask/);
  await k.closeAll(); await k.stop(); await other.stop();
});

test("a server that stops answering is stopped and the next call starts a new one", async () => {
  const k = kit(true);
  const { tabId } = await k.open("https://example.com");
  const hung = assert.rejects(k.type(tabId, "HANG"), /stopped/);
  await new Promise((r) => setTimeout(r, 200));
  await k.stop();
  await hung;
  assert.ok(Array.isArray((await k.tabs()).tabs));
  await k.closeAll(); await k.stop();
});

test("a missing claude binary is a plain error", async () => {
  await assert.rejects(make({ settings: {}, act: false }).tabs(), /CLAUDE_BIN is not set/);
  await assert.rejects(make({ settings: { CLAUDE_BIN: "/nonexistent/claude" }, act: false }).tabs(), /stopped|failed|ENOENT/);
});

test("profiles() reports a helper failure", async () => {
  await assert.rejects(kit().profiles(), /chrome-profile list failed/);
  await assert.rejects(kit().openProfile("--evil"), /name an account/);
});

// Closing the group's last tab closes its Chrome window, so every ask would open and close a window on the person's screen.
test("the group's last tab is parked on a blank page, and the next ask takes it instead of opening a window", async () => {
  const k = kit();
  const { tabId } = await k.open("https://example.com");
  await k.closeAll();
  assert.deepEqual((await k.tabs()).tabs.map((t) => [t.tabId, t.url, t.kitTab]), [[tabId, "about:blank", false]]);
  const before = calls().length;
  const again = await k.open("https://example.com");
  assert.equal(again.tabId, tabId, "the parked tab is reused");
  assert.ok(!calls().slice(before).some((c) => c.name === "tabs_create_mcp" || c.args?.createIfEmpty), "no new tab, no new window");
  await k.closeAll(); await k.stop();
});

test("a parked tab the person has used since is left alone", async () => {
  const k = kit();
  const { tabId } = await k.open("https://example.com");
  await k.closeAll();
  const sf = process.env.FAKE_STATE, j = JSON.parse(fs.readFileSync(sf, "utf8"));
  j.tabs = j.tabs.map(([id, t]) => [id, id === tabId ? { ...t, url: "https://mail.example.com/", title: "Inbox" } : t]);
  fs.writeFileSync(sf, JSON.stringify(j)); // the person typed a URL into the parked tab
  const r = await k.open("https://example.com");
  assert.notEqual(r.tabId, tabId);
  await k.closeAll();
  assert.deepEqual((await k.tabs()).tabs.map((t) => [t.tabId, t.url]), [[tabId, "https://mail.example.com/"]], "the person's tab is untouched");
  await k.stop();
});

test("a tab whose page will not go blank is closed, not left showing the page", async () => {
  fs.rmSync(process.env.FAKE_STATE, { force: true });
  process.env.FAKE_NO_BLANK = "1";
  try {
    const k = kit();
    await k.open("https://example.com");
    await k.closeAll();
    assert.equal((await k.tabs()).tabs.length, 0);
    await k.stop();
  } finally { delete process.env.FAKE_NO_BLANK; }
});

test("two asks at once: each owns its own tab and one's closeAll leaves the other's open", async () => {
  fs.rmSync(path.join(state, "chrome-group.json"), { force: true });
  process.env.FAKE_DELAY = "200"; // both see "no group" before either creates it
  const a = kit(), b = kit();
  const [ra, rb] = await Promise.all([a.open("https://example.com"), b.open("https://example.com")]);
  delete process.env.FAKE_DELAY;
  assert.notEqual(ra.tabId, rb.tabId, "the two asks must not share a tab");
  await a.closeAll();
  const left = (await b.tabs()).tabs.map((t) => t.tabId);
  assert.ok(left.includes(rb.tabId), "b's tab survives a's closeAll");
  assert.equal((await b.text(rb.tabId)).text.includes("documentation examples"), true);
  await b.closeAll(); await a.stop(); await b.stop();
});

test("no local Chrome: looking opens none; for a page the helper is run, the local browser is awaited and selected, never the Mac", async () => {
  const flag = path.join(state, "local-up");
  const helper = path.join(state, "fake-chrome-profile.sh");
  fs.writeFileSync(helper, `#!/bin/sh\ntouch "${flag}"\n`, { mode: 0o755 });
  fs.rmSync(flag, { force: true });
  process.env.FAKE_LOCAL_FILE = flag;
  try {
    const k = kit(false, { CHROME_PROFILE_BIN: helper });
    assert.equal((await k.browsers()).selected, null);
    assert.deepEqual((await k.tabs()).tabs, []);
    assert.ok(!fs.existsSync(flag), "looking opens no Chrome");
    await k.open("https://example.com");
    assert.equal((await k.browsers()).selected.osPlatform, "Linux");
    assert.ok(fs.existsSync(flag));
    await k.closeAll(); await k.stop();

    fs.rmSync(flag, { force: true });
    const never = kit(false, { CHROME_PROFILE_BIN: "true", LOCAL_WAIT_MS: 1500 });
    await assert.rejects(never.open("https://example.com"), /no local Chrome connected.*Browser 2 \(macOS\).*Nothing was done on another machine/);
    assert.ok(!names().slice(-3).includes("tabs_context_mcp"), "nothing ran on the Mac");

    const mac = kit(false, { CHROME_PROFILE_BIN: "false" });
    assert.equal((await mac.use("mac")).selected.osPlatform, "macOS");
    await mac.stop();
  } finally { delete process.env.FAKE_LOCAL_FILE; }
});

// A Miro board is a canvas: get_page_text and find report "nothing" as an error, which threw away the rest of the cell.
test("a page with no text and a find with no match come back empty, not as errors", async () => {
  const k = kit();
  const o = await k.open("https://canvas.example.com/", { text: false });
  const t = await k.text(o.tabId);
  assert.equal(t.text, ""); assert.match(t.note, /No text content/);
  const f = await k.find(o.tabId, "nothing like this");
  assert.equal(f.result, ""); assert.match(f.note, /No matching elements/);
  assert.match((await k.find(o.tabId, "the link")).result, /ref_2/);
  await k.closeAll(); await k.stop();
});

// A session wrote its own setTimeout loop to wait for a newly opened profile to connect; the REPL has no timers.
test("openProfile waits for the profile's browser to connect and names it", async () => {
  const flag = path.join(state, "extra-up");
  const helper = path.join(state, "fake-open-profile.sh");
  fs.writeFileSync(helper, `#!/bin/sh\n(sleep 1; touch "${flag}") &\n`, { mode: 0o755 });
  fs.rmSync(flag, { force: true });
  process.env.FAKE_EXTRA_FILE = flag;
  try {
    const k = kit(false, { CHROME_PROFILE_BIN: helper, LOCAL_WAIT_MS: 5000 });
    const r = await k.openProfile("rincewind@example.com");
    assert.equal(r.newBrowser?.name, "Browser 3");
    await k.stop();

    const again = kit(false, { CHROME_PROFILE_BIN: "true", LOCAL_WAIT_MS: 1500 });
    const r2 = await again.openProfile("rincewind@example.com");
    assert.equal(r2.newBrowser, null); assert.match(r2.note, /no new browser connected within 2 s/);
    await again.stop();
  } finally { delete process.env.FAKE_EXTRA_FILE; }
});

// A page handed to the helper opens in a tab the kit does not own, and an open profile needs no second window.
test("openProfile opens no window for a profile that is already open, and never hands the helper a page", async () => {
  const dir = path.join(state, "chrome-user"), args = path.join(state, "helper-args"), helper = path.join(state, "fake-profile-list.sh");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(helper, `#!/bin/sh\necho "$@" >> "${args}"\n[ "$1" = list ] && printf 'Profile 3  vimes@example.com  Sam\\nProfile 4  rincewind@example.com  Rincewind\\n'\nexit 0\n`, { mode: 0o755 });
  const k = kit(false, { CHROME_PROFILE_BIN: helper, CHROME_USER_DIR: dir, LOCAL_WAIT_MS: 1000 });
  const opens = () => fs.readFileSync(args, "utf8").trim().split("\n").filter((l) => l !== "list");

  fs.writeFileSync(path.join(dir, "Local State"), JSON.stringify({ profile: { last_active_profiles: ["Profile 4"] } }));
  const r = await k.openProfile("rincewind@example.com", "https://example.com/dashboard");
  assert.equal(r.opened, false); assert.match(r.note, /already open/);
  assert.deepEqual(opens(), []);

  const other = await k.openProfile("vimes@example.com", "https://example.com/dashboard");
  assert.equal(other.opened, true);
  assert.deepEqual(opens(), ["vimes@example.com"]);
  await k.stop();
});

// On a desktop that allows it, the person never sees the window the extension makes: it opens out of sight and is closed
// after the ask. test/fake-hyprctl.mjs stands in for the desktop.
const HYPRCTL = path.join(path.dirname(fileURLToPath(import.meta.url)), "fake-hyprctl.mjs");
const onDesk = async (windows, fn) => {
  const f = path.join(state, "desk.json");
  fs.writeFileSync(f, JSON.stringify({ armed: null, windows })); fs.rmSync(process.env.FAKE_STATE, { force: true });
  process.env.FAKE_DESK = f;
  const get = () => JSON.parse(fs.readFileSync(f, "utf8"));
  try { await fn(get, (g) => { const d = get(); g(d); fs.writeFileSync(f, JSON.stringify(d)); }); } finally { delete process.env.FAKE_DESK; fs.rmSync(process.env.FAKE_STATE, { force: true }); }
};
const linux = { skip: process.platform !== "linux" && "Hyprland is Linux only" };
const MINE = { address: "0xa1", title: "Clacks - Google Chrome", tags: [] };

test("the Claude window opens out of sight and is gone after the ask", linux, () => onDesk([MINE], async (desk) => {
  const k = kit(false, { HYPRCTL });
  await k.open("https://example.com");
  assert.deepEqual(desk().windows.map((w) => [w.address, w.tags]), [["0xa1", []], ["0xc1", ["ask-kit-claude*"]]]);
  await k.closeAll();
  assert.deepEqual(desk().windows, [MINE]);
  assert.equal(desk().armed, null, "no window of the person's is caught later");
  await k.stop();
}));

test("a link the person opened in the hidden window is shown to them, not closed", linux, () => onDesk([MINE], async (desk, edit) => {
  const k = kit(false, { HYPRCTL });
  await k.open("https://example.com");
  edit((d) => { Object.assign(d.windows[1], { link: true, title: "Their link - Google Chrome" }); });
  await k.closeAll();
  assert.deepEqual(desk().windows[1], { address: "0xc1", title: "Their link - Google Chrome", tags: [], link: true, workspace: "7" });
  await k.stop();
}));

test("such a link comes on their screen while the ask still runs, and Claude's own pages do not", linux, () => onDesk([MINE], async (desk, edit) => {
  const k = kit(false, { HYPRCTL }), wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await k.open("https://example.com");
  await wait(3500);
  assert.deepEqual(desk().windows[1].tags, ["ask-kit-claude*"], "its own page keeps the window hidden");
  edit((d) => { Object.assign(d.windows[1], { link: true, title: "Their link - Google Chrome" }); });
  await wait(4000);
  assert.equal(desk().windows[1].workspace, "7");
  await k.closeAll(); await k.stop();
}));

test("show() puts the tab on the person's screen and leaves it open", linux, () => onDesk([MINE], async (desk) => {
  const k = kit(false, { HYPRCTL });
  const { tabId } = await k.open("https://example.com");
  assert.deepEqual(await k.show(tabId), { tabId, shown: true });
  await k.closeAll();
  assert.equal(desk().windows[1].workspace, "7"); assert.deepEqual(desk().windows[1].tags, []);
  assert.deepEqual((await k.tabs()).tabs.map((t) => t.tabId), [tabId]);
  await k.stop();
}));

test("a profile window the kit had to open is hidden, and closed once the Claude window exists", linux, () => onDesk([MINE], async (desk) => {
  const flag = path.join(state, "desk-local-up"), helper = path.join(state, "fake-desk-profile.mjs");
  fs.rmSync(flag, { force: true });
  fs.writeFileSync(helper, `#!/usr/bin/env node\nimport fs from "node:fs";const f=process.env.FAKE_DESK,d=JSON.parse(fs.readFileSync(f,"utf8"));d.windows.push({address:"0xb1",title:"New Tab - Google Chrome",tags:d.armed?["ask-kit-"+d.armed+"*"]:[]});d.armed=null;fs.writeFileSync(f,JSON.stringify(d));fs.writeFileSync(${JSON.stringify(flag)},"");\n`, { mode: 0o755 });
  process.env.FAKE_LOCAL_FILE = flag;
  try {
    const k = kit(false, { HYPRCTL, CHROME_PROFILE_BIN: helper, LOCAL_WAIT_MS: 5000 });
    await k.openProfile("rincewind@example.com");
    assert.deepEqual(desk().windows[1], { address: "0xb1", title: "New Tab - Google Chrome", tags: ["ask-kit-profile*"] });
    await k.open("https://example.com");
    assert.deepEqual(desk().windows.map((w) => w.address), ["0xa1", "0xc1"]);
    await k.closeAll(); assert.deepEqual(desk().windows, [MINE]);
    await k.stop();
  } finally { delete process.env.FAKE_LOCAL_FILE; }
}));

test("a tab the ask forgot to close goes with its window when the ask ends", linux, () => onDesk([MINE], async (desk) => {
  const code = `import { make } from ${JSON.stringify(new URL("../chrome.mjs", import.meta.url).href)};
    const k = make({ settings: { CLAUDE_BIN: ${JSON.stringify(FAKE)}, CHROME_PROFILE_BIN: "false", HYPRCTL: ${JSON.stringify(HYPRCTL)} }, act: false });
    await k.open("https://example.com"); process.exit(0);`;
  execFileSync(process.execPath, ["--input-type=module", "-e", code], { env: process.env });
  assert.deepEqual(desk().windows, [MINE]);
}));

// A killed process cannot clean up after itself: the cleaner it started does.
for (const signal of ["SIGTERM", "SIGKILL"]) test(`an ask killed with ${signal} leaves no tab and no window`, linux, () => onDesk([MINE], async (desk) => {
  const code = `import { make } from ${JSON.stringify(new URL("../chrome.mjs", import.meta.url).href)};
    const k = make({ settings: { CLAUDE_BIN: ${JSON.stringify(FAKE)}, CHROME_PROFILE_BIN: "false", HYPRCTL: ${JSON.stringify(HYPRCTL)} }, act: false });
    await k.open("https://example.com"); console.log("open"); setInterval(() => {}, 1000);`;
  const p = spawn(process.execPath, ["--input-type=module", "-e", code], { env: process.env, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => p.stdout.once("data", r));
  assert.equal(desk().windows.length, 2);
  p.kill(signal);
  for (let i = 0; i < 60 && desk().windows.length > 1; i++) await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(desk().windows, [MINE]);
}));

test("the profile's only window, which Chrome keeps with an empty tab, is closed too", linux, () => onDesk([MINE], async (desk, edit) => {
  edit((d) => { d.lastWindow = true; });
  const k = kit(false, { HYPRCTL });
  await k.open("https://example.com"); await k.closeAll();
  assert.deepEqual(desk().windows, [MINE]);
  await k.stop();
}));
