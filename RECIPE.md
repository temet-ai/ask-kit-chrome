# Recipe: chrome kit

## What it answers

What a page shows in the person's own signed-in Chrome, which tabs are open in Chrome's Claude tab group, the console and
network of a page, screenshots saved to files, and which Chrome profile belongs to which account. With `act` it also clicks,
types, sets form fields, runs JavaScript, uploads files, and closes or navigates tabs it did not open.

## What it needs

- Node 22 or newer.
- The `claude` binary (`CLAUDE_BIN`: detected under mise's `installs/claude/latest`, `PATH`, `~/.local/bin`).
- The Claude in Chrome extension, signed in, in a running Chrome.
- Optional: `chrome-profile` (`CHROME_PROFILE_BIN`) printing `Profile N  <email>  <name>` lines for `list` and opening a profile
  for `<email> [url]`.

## What it reads and runs

- Starts one `claude --claude-in-chrome-mcp` per REPL (newline-delimited JSON-RPC: `initialize`, `notifications/initialized`,
  `tools/call`), selects a browser with `list_connected_browsers` and `select_browser` (local by default), kills it on a call
  timeout, after 10 minutes idle and on exit.
- Creates tabs with `tabs_context_mcp {createIfEmpty}` (when no group exists) and `tabs_create_mcp`, navigates, reads with
  `get_page_text`, `read_page`, `find`, `computer` (screenshot, zoom, scroll, hover, wait), `read_console_messages`,
  `read_network_requests`. Console and network capture start when first requested for a tab, so `console` and `network` attach
  first and may reload the kit's own tab.
- Acting functions are named in `acts`: `chrome.click`, `drag`, `type`, `key`, `formInput`, `js`, `upload`, `uploadImage`,
  `closeOther`, `navigateOther`. The module also checks `act` itself for scrolling, hovering, reloading or navigating a tab it
  did not open.
- Writes screenshots to `$ASK_KIT_STATE/chrome-shots` and the ids of the tabs it opened, with the REPL's pid, to
  `$ASK_KIT_STATE/chrome-tabs.json` so a later run can close tabs a dead one left.
- On Hyprland, runs `hyprctl` to keep the Claude window out of sight and to close or show it (`offscreen.mjs`).
- Runs `chrome-profile list` and `chrome-profile <email>`, without a page to open. No email address or account name is stored in the kit.

## Rebuild it from an empty folder

Write `ask-kit.toml` with one `module` source named `chrome`, the settings `CLAUDE_BIN` (required) and `CHROME_PROFILE_BIN`,
`acts` as above, and a `route_hint` that separates it from the headless `browser` kit. Write `chrome.mjs` exporting
`make({settings, act})`: spawn the MCP server, wrap each tool, own the tab bookkeeping (kit tabs only), mask secrets in URLs,
refuse dialog code. Test it against a fake MCP server that keeps the tab group in a shared file so two processes see one
Chrome. Prove it with `ask-kit ask --domain chrome` on harmless reads, once each.
