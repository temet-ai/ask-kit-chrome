#!/usr/bin/env node
// A fake `hyprctl` over the windows in $FAKE_DESK: {armed, windows: [{address, title, tags}]}. It reads the few Lua calls
// offscreen.mjs makes. fake-claude.mjs and the fake chrome-profile open and close windows in the same file.
import fs from "node:fs";
const F = process.env.FAKE_DESK, d = JSON.parse(fs.readFileSync(F, "utf8"));
const args = process.argv.slice(2).filter((a, i, l) => a !== "-j" && a !== "-i" && l[i - 1] !== "-i"), [what, lua = ""] = args;
const save = () => { fs.writeFileSync(`${F}.${process.pid}`, JSON.stringify(d)); fs.renameSync(`${F}.${process.pid}`, F); };
const out = (x) => console.log(typeof x === "string" ? x : JSON.stringify(x));
if (what === "monitors") out([{ x: 0, y: 0, width: 1920, height: 1080, scale: 1, transform: 0 }]);
else if (what === "activeworkspace") out({ name: "7" });
else if (what === "clients") out(d.windows);
else if (what === "dispatch") { const a = /address:(\w+)/.exec(lua)[1]; d.windows = d.windows.filter((w) => w.address !== a); save(); out("ok"); }
else if (what === "eval") {
  const tag = /tag = "([+-])ask-kit-(\w+)"/.exec(lua);
  if (/hl\.on\(/.test(lua)) d.armed = tag[2];
  else if (tag?.[1] === "-") { const w = d.windows.find((x) => lua.includes(`address:${x.address}"`)); w.tags = []; w.workspace = /workspace = "(\w+)"/.exec(lua)[1]; }
  else d.armed = null;
  save(); out("ok");
}
