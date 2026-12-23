#!/usr/bin/env node
// A fake `claude --claude-in-chrome-mcp`: two browsers, a tab group, a few pages. Logs every tools/call to $FAKE_LOG.
import fs from "node:fs";
import readline from "node:readline";

const LOG = process.env.FAKE_LOG;
const log = (o) => LOG && fs.appendFileSync(LOG, JSON.stringify(o) + "\n");
const ALL = [
  { deviceId: "dev-linux", name: "Browser 1", osPlatform: "Linux", connectedAt: 1, isLocal: true },
  { deviceId: "dev-mac", name: "Browser 2", osPlatform: "macOS", connectedAt: 2, isLocal: false },
];
// FAKE_LOCAL_FILE: the Linux browser is connected only while that file exists
// FAKE_EXTRA_FILE: a third browser (another local profile) is connected only while that file exists
const EXTRA = { deviceId: "dev-linux-2", name: "Browser 3", osPlatform: "Linux", connectedAt: 3, isLocal: true };
const browsers = () => [...ALL, ...(process.env.FAKE_EXTRA_FILE && fs.existsSync(process.env.FAKE_EXTRA_FILE) ? [EXTRA] : [])]
  .filter((b) => b === EXTRA || !(b.isLocal && process.env.FAKE_LOCAL_FILE && !fs.existsSync(process.env.FAKE_LOCAL_FILE)));
const PAGES = {
  "https://example.com/": { title: "Example Domain", text: "Example Domain\nThis domain is for use in documentation examples.\nLearn more" },
  "https://canvas.example.com/": { title: "Canvas", text: "" },
  "https://secret.invalid/?token=abc123&x=1": { title: "Secret", text: "tokenised" },
};
// the tab group lives in Chrome, not in the server: share it between server processes through a file
const SF = process.env.FAKE_STATE;
let selected = null, group = null, nextTab = 100;
let tabs = new Map();
const load = () => { if (SF && fs.existsSync(SF)) { const j = JSON.parse(fs.readFileSync(SF, "utf8")); group = j.group; nextTab = j.nextTab; tabs = new Map(j.tabs); } };
// renamed into place: two servers share these files, and a half-written one would crash the other
const put = (f, o) => { fs.writeFileSync(`${f}.${process.pid}`, JSON.stringify(o)); fs.renameSync(`${f}.${process.pid}`, f); };
const save = () => SF && put(SF, { group, nextTab, tabs: [...tabs] });
// FAKE_DESK: the desktop's windows, shared with fake-hyprctl.mjs. The group has its own window, as the extension makes it.
const desk = (fn) => { const f = process.env.FAKE_DESK; if (f) { const d = JSON.parse(fs.readFileSync(f, "utf8")); fn(d); put(f, d); } };
const openWindow = () => desk((d) => { d.windows.push({ address: "0xc1", title: "New Tab - Google Chrome", tags: d.armed ? [`ask-kit-${d.armed}*`] : [] }); d.armed = null; });
const titleWindow = (title) => desk((d) => { const w = d.windows.find((x) => x.address === "0xc1" && !x.link); if (w) w.title = `${title} - Google Chrome`; });
const closeWindow = () => desk((d) => { if (d.lastWindow) { const w = d.windows.find((x) => x.address === "0xc1"); if (w) w.title = "New Tab - Google Chrome"; } else d.windows = d.windows.filter((w) => w.address !== "0xc1" || w.link); });
const NAG = "<system-reminder>You used a single tool call this turn. Prefer browser_batch.</system-reminder>";
const ASK = "Before any browser action, you MUST call the AskUserQuestion tool with a question listing EVERY connected browser.";
const ctx = (id) => ({ type: "text", text: `\n\nTab Context:\n${id ? `- Executed on tabId: ${id}\n` : ""}- Available tabs:\n${[...tabs].map(([i, t]) => `  • tabId ${i}: "${t.title}" ("${t.url}")`).join("\n")}` });
const reply = (id, content, isError = false) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { content, isError } }) + "\n");
const text = (t) => ({ type: "text", text: t });

function tool(name, a) {
  if (name === "list_connected_browsers") return [text(JSON.stringify(browsers())), text(selected ? "picked" : ASK)];
  if (name === "select_browser") {
    const b = browsers().find((x) => x.deviceId === a.deviceId);
    if (!b) return { err: [text(`No connected browser has deviceId "${a.deviceId}".`)] };
    selected = b; return [text(`Selected browser "${b.name}".`)];
  }
  if (!selected) return { err: [text(ASK)] };
  if (name === "tabs_context_mcp") {
    if (!group) {
      if (!a.createIfEmpty) return [text("No MCP tab groups found. Use createIfEmpty: true to create a group."), text(NAG)];
      group = 1; openWindow(); const id = nextTab++; tabs.set(id, { title: "New Tab", url: "chrome://newtab/" });
    }
    return [text(JSON.stringify({ availableTabs: [...tabs].map(([tabId, t]) => ({ tabId, ...t })), tabGroupId: group })), ctx(), text(NAG)];
  }
  if (!group) return { err: [text("No MCP tab group exists.")] };
  if (name === "tabs_create_mcp") { const id = nextTab++; tabs.set(id, { title: "New Tab", url: "chrome://newtab/" }); return [text(`Created new tab. Tab ID: ${id}`), ctx(id), text(NAG)]; }
  if (a.tabId != null && !tabs.has(a.tabId)) return { err: [text(`Tab ${a.tabId} is not in Claude's tab group for this session.`)] };
  const t = tabs.get(a.tabId);
  switch (name) {
    case "navigate": { if (!/^https?:/.test(a.url)) return { err: [text(`Failed to navigate: Invalid URL: ${a.url}`)] }; const u = new URL(a.url).href; const p = PAGES[u] ?? { title: u, text: "" }; t.url = u; t.title = p.title; t.text = p.text; t.logs = []; titleWindow(t.title); return [text(`Navigated to ${u}`), ctx(a.tabId), text(NAG)]; }
    case "get_page_text": if (t.title === "Canvas") return { err: [text("No text content found. Page may contain only images, videos, or canvas-based content.")] }; return [text(`Title: ${t.title}\nURL: ${t.url}\nSource element: <body>\n---\n${t.text ?? ""}`), ctx(a.tabId)];
    case "read_page": return [text(`heading "${t.title}" [ref_1]\nlink "Learn more" [ref_2] href="https://iana.org/x?key=zzz"\n\nViewport: 100x100`), ctx(a.tabId)];
    case "find": if (/nothing/.test(a.query)) return { err: [text("No matching elements found. Try words that appear on the page, or use read_page to list its elements.")] }; return [text(`1 element shares words with the query:\nref_2 link "Learn more"`), ctx(a.tabId)];
    case "read_console_messages": { t.attached = true; return [text("No console messages found for this tab."), ctx(a.tabId)]; }
    case "read_network_requests": { t.attached = true; return [text(`Found 1 network request:\n\n1. url: ${t.url}\n   method: GET\n   statusCode: 200`), ctx(a.tabId)]; }
    case "computer":
      if (a.action === "screenshot" || a.action === "zoom") return [text("Successfully captured screenshot (1x1, png) - ID: ss_1"), ctx(a.tabId), { type: "image", mimeType: "image/png", data: Buffer.from("PNGDATA").toString("base64") }];
      return [text(`did ${a.action}`), ctx(a.tabId)];
    case "javascript_tool":
      if (a.text.includes("location.replace('about:blank')")) {
        if (process.env.FAKE_NO_BLANK) return { err: [text("Script failed: the page blocks it")] };
        t.url = "about:blank"; t.title = "about:blank"; t.text = "";
      }
      return [text(`ran: ${a.text}`), ctx(a.tabId)];
    case "form_input": case "file_upload": case "upload_image": return [text("ok"), ctx(a.tabId)];
    case "tabs_close_mcp": tabs.delete(a.tabId); if (!tabs.size) { group = null; closeWindow(); } return [text(`Closed tab ${a.tabId}.`), ctx()];
  }
  return { err: [text(`unknown tool ${name}`)] };
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } }) + "\n");
  if (m.method === "tools/call") {
    log({ name: m.params.name, args: m.params.arguments });
    if (m.params.arguments?.text === "HANG") return; // never answers
    if (process.env.FAKE_DELAY && m.params.name === "tabs_context_mcp") { load(); const r0 = tool(m.params.name, m.params.arguments ?? {}); save(); return setTimeout(() => (Array.isArray(r0) ? reply(m.id, r0) : reply(m.id, r0.err, true)), Number(process.env.FAKE_DELAY)); }
    load();
    const r = tool(m.params.name, m.params.arguments ?? {});
    save();
    return Array.isArray(r) ? reply(m.id, r) : reply(m.id, r.err, true);
  }
});
process.stdin.on("end", () => process.exit(0));
