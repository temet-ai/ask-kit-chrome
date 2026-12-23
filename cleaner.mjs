// Closes what an ask left in Chrome when its process is gone, however it ended. chrome.mjs starts one, detached, with the
// first tab an ask opens; a killed process cannot clean up after itself. It ends within a second or two of the ask.
import { make } from "./chrome.mjs";
import { offscreen } from "./offscreen.mjs";

const { pid, parent, settings } = JSON.parse(process.argv[2]);
const alive = (p) => { try { process.kill(p, 0); return true; } catch (e) { return e.code === "EPERM"; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// An ask is also over when the agent that ran it is gone, even if its REPL process lingers.
while (alive(pid) && alive(parent)) await sleep(1000);
if (alive(pid)) { await sleep(2000); if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } await sleep(200); } }

const kit = make({ settings, act: false, cleaner: true }), off = offscreen({ bin: settings.HYPRCTL || "hyprctl" });
if (kit.leftBy(pid) || (await off.hidden()).length) {
  await kit.tabs().catch(() => {}); // the first look closes the tabs of dead asks
  await kit.stop();
  if (!kit.othersWork() && (await off.ready())) off.releaseSync();
}
process.exit(0);
