// The person's own Chrome (their sign-ins, cookies and open tabs), reached through the Claude in Chrome extension
// and a stdio MCP server that the claude binary ships. One server per REPL, reused across calls, killed when it
// stops answering, when it has been idle, and when the REPL ends. The kit selects a browser itself: the local one,
// or the one `use()` names ("mac", "Browser 2", a deviceId). It never asks the person to choose.
//
// Tabs: the kit opens pages only in tabs it created (in Chrome's Claude tab group) and closes only those. A tab id
// from `tabs()` with `kitTab: false` belongs to someone else: reading it is fine, scrolling, hovering, reloading,
// navigating or closing it needs act. Only the tabs of that group are visible, not every tab of the browser.
// Every function that takes a tab takes its numeric id. Page text and URLs have tokens, keys and codes masked as ***.
//
// A target is {ref: "ref_3"} (from tree() or find()) or {x, y} in viewport pixels.

type Target = { ref: string } | { x: number; y: number };
type Tab = { tabId: number; title: string; url: string; kitTab: boolean };

declare const chrome: {
  act: never; // see info().act
  info(): { claudeBin: string; chromeProfile: string; selected?: { deviceId: string; name: string; osPlatform: string; isLocal: boolean }; ownedTabs: number[]; shotsFolder: string; act: boolean };

  // ---- reading: allowed without act -------------------------------------------------------
  // Choose the browser: undefined or "local" is the one running on this machine; "mac" or "macOS" the Mac's; or a name or deviceId. Restarts the MCP server.
  use(browser?: string): Promise<{ selected: object }>;
  // The connected browsers (deviceId, name, osPlatform, isLocal, selected).
  browsers(): Promise<{ selected: object; browsers: object[] }>;
  // Tabs in Chrome's Claude tab group, with kitTab true for the ones this kit opened.
  tabs(): Promise<{ browser: string; platform: string; tabs: Tab[]; note: string }>;
  // Open a URL (http or https only, no credentials in it) in a NEW tab of the kit's own and read it: title, final URL, text.
  // The tab stays open for later calls (tree, find, screenshot, console, network): close it with close(tabId) or closeAll() when done.
  // capture: true attaches console and network capture before the load (the first attach can take up to 20 s).
  open(url: string, o?: { text?: boolean; textLimit?: number; capture?: boolean }): Promise<{ tabId: number; requested: string; finalUrl: string; title?: string; pageUrl?: string; text?: string; textError?: string; navigated: string }>;
  // Load another URL in a tab the kit opened (any other tab needs act).
  go(tab: number, url: string): Promise<{ tabId: number; finalUrl: string }>;
  // Visible text of the page (default 6000 characters, at most 50000).
  // A page with no text (canvas or images only) gives text "" and a note, not an error.
  text(tab: number, o?: { limit?: number }): Promise<{ tabId: number; text: string; note?: string }>;
  // The accessibility tree: lines like `link "Learn more" [ref_1] href="..."`. filter "interactive" (default) or "all"; ref narrows to one element and its children.
  tree(tab: number, o?: { filter?: "interactive" | "all"; depth?: number; ref?: string; limit?: number }): Promise<{ tabId: number; tree: string }>;
  // Elements by plain words ("search box", "the Save button"): up to 20, each with a ref.
  // No match gives result "" and a note, not an error.
  find(tab: number, query: string): Promise<{ tabId: number; query: string; result: string; note?: string }>;
  // A screenshot saved as a file under the state folder (chrome-shots/); returns the path, never the image. scale 0.1 to 1.
  screenshot(tab: number, o?: { scale?: number }): Promise<{ tabId: number; path: string; info?: string; note: string }>;
  // A region [x0, y0, x1, y1] of the viewport, saved as a file.
  zoom(tab: number, region: [number, number, number, number], o?: { scale?: number }): Promise<{ tabId: number; path: string; info?: string }>;
  // Console messages, filtered by a regex. Capture starts when first asked for a tab: reload: true (kit tabs only) loads the page again so its load is captured.
  console(tab: number, o?: { pattern?: string; onlyErrors?: boolean; limit?: number; reload?: boolean }): Promise<{ tabId: number; messages: string; note?: string }>;
  // Network requests (url, method, status), filtered by a URL substring. Same capture rule as console().
  network(tab: number, o?: { urlPattern?: string; limit?: number; reload?: boolean }): Promise<{ tabId: number; requests: string; note?: string }>;
  // Scroll, hover and wait on a tab the kit opened (any other tab needs act). Hover and scrollTo take a target or a ref.
  scroll(tab: number, o?: { direction?: "up" | "down" | "left" | "right"; amount?: number; at?: [number, number] }): Promise<{ tabId: number; did: string; said: string }>;
  hover(tab: number, target: Target): Promise<{ tabId: number; did: string; said: string }>;
  scrollTo(tab: number, ref: string): Promise<{ tabId: number; did: string; said: string }>;
  wait(tab: number, seconds: number): Promise<{ tabId: number; did: string; said: string }>;
  // Close a tab this kit opened. Always do this when finished; closeAll() closes every one.
  close(tab: number): Promise<{ tabId: number; closed: boolean; said: string }>;
  closeAll(): Promise<{ closed: object[] }>;
  // Give a tab you opened to the person: its window comes on their screen and closeAll() leaves it open. For a page they
  // must act on (a sign-in, a permission) or asked to have left open. On Hyprland the window is out of sight until then.
  show(tab: number): Promise<{ tabId: number; shown: boolean }>;
  // tabs(), browsers() and profiles() only look: they never open Chrome.
  // Stop the MCP server now (it also stops by itself).
  stop(): Promise<{ stopped: boolean }>;
  // The live mapping of Chrome profile to account, as `chrome-profile list` prints it. No account is stored in the kit.
  profiles(): Promise<{ text: string }>;
  // Open an account's Chrome profile and wait up to 20 s for a new browser to connect.
  // A profile that is already open is left as it is (opened: false). It takes no URL: open the page with open(url) after.
  // Use the email from profiles(). newBrowser is the one that connected (pass its name to use()), or null with a note.
  openProfile(account: string): Promise<{ opened: boolean; said: string; connected: object[]; newBrowser: object | null; note?: string }>;
  isLocal(url: string): boolean;

  // ---- acting: each needs act (ask with act: true) -----------------------------------------
  click(tab: number, target: Target, o?: { button?: "left" | "right" | "double" | "triple"; modifiers?: string }): Promise<{ tabId: number; did: string; said: string }>;
  drag(tab: number, from: { x: number; y: number }, to: { x: number; y: number }): Promise<{ tabId: number; did: string; said: string }>;
  type(tab: number, text: string): Promise<{ tabId: number; did: string; said: string }>;
  // Space-separated keys: "Enter", "ctrl+a", "Tab Tab".
  key(tab: number, keys: string, o?: { repeat?: number }): Promise<{ tabId: number; did: string; said: string }>;
  formInput(tab: number, ref: string, value: string | number | boolean): Promise<{ tabId: number; ref: string; said: string }>;
  // Run JavaScript in the page (top-level await works; the last expression is the result). Code that calls alert, confirm or prompt is refused.
  js(tab: number, code: string): Promise<{ tabId: number; result: string }>;
  // Files on this machine to a file input found with tree() or find().
  upload(tab: number, ref: string, paths: string[]): Promise<{ tabId: number; said: string }>;
  uploadImage(tab: number, imageId: string, target: Target): Promise<{ tabId: number; said: string }>;
  closeOther(tab: number): Promise<{ tabId: number; closed: boolean; said: string }>;
  navigateOther(tab: number, url: string): Promise<{ tabId: number; finalUrl: string }>;
};
