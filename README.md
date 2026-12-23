# ask-kit-chrome

An [ask-kit](https://github.com/temet-ai/ask-kit) kit that lets your coding agent's `ask` tool read, and when asked
to act operate, **your own signed-in Chrome**: your accounts, cookies and open tabs. A cheap model drives the browser
outside your agent's context and answers with what the page shows, the console and network of a page, and the path of
a screenshot it saved.

It is the counterpart of [ask-kit-browser](https://github.com/temet-ai/ask-kit-browser). That kit opens a fresh headless
browser with an empty profile for public or local pages. This one is for pages that need you to be signed in: a dashboard,
a cloud console, a document, an internal tool, what is open in a tab, the Chrome on your Mac.

Questions from its bench:

- Open https://example.com in my Chrome and tell me its title and its main heading.
- Which Chrome browsers are connected, and which tabs are open?
- Which Chrome profiles do I have, and which account does each one use?

## Install

You need [ask-kit](https://github.com/temet-ai/ask-kit#set-it-up), Node 22 or newer, the `claude` binary, and the Claude in
Chrome extension signed in to Chrome. The kit runs `claude --claude-in-chrome-mcp` (a stdio MCP server the binary ships) and
finds the binary on `PATH` and under mise's `installs/claude`; the `CLAUDE_BIN` setting overrides that. Optional: a
`chrome-profile` helper (`chrome-profile list`, `chrome-profile <email> [url]`) for the profile-to-account mapping; the
`CHROME_PROFILE_BIN` setting names it. Nothing is installed for you.

```sh
ask-kit kit install temet-ai/ask-kit-chrome        # shows what it reaches, changes and runs
ask-kit kit install temet-ai/ask-kit-chrome --yes  # installs and enables it
```

Restart your agents so `ask` lists `chrome`.

## What it does

| | |
|---|---|
| Reads (no `act`) | list connected browsers and the tabs of Chrome's Claude tab group; open a URL in a new tab of its own; page text; the accessibility tree; find elements by plain words; screenshot to a file; console messages and network requests filtered by a pattern; scroll and hover in its own tab; the profile-to-account mapping |
| Acts (needs `act`) | click, drag, type, key presses, form fields, JavaScript, file upload, image upload, closing or navigating a tab it did not open |
| Scripts | `page` (read a URL, optional screenshot or find), `errors` (console and network of a page), `tabs` (browsers, tabs, profiles) |

Safety:

- It opens your Chrome only for a page that needs you signed in. Public pages and dev servers go to the headless `browser` kit,
  and asking which tabs or browsers are open never starts Chrome. Tabs an ask forgets are closed when it ends,
  also when it is killed: a small process (`cleaner.mjs`) waits for the ask to be gone, closes what it left, and ends.
- It opens pages in new tabs it creates and closes only those. It never closes, reloads or navigates a tab it did not open
  unless the caller asked for a change. Tabs a dead run left behind are closed by the next run; a live run's are not touched.
- It selects the browser itself: the local one, or the one the question names ("on the Mac"). It never asks you to pick. If a page must be opened and no local Chrome is connected, it runs `chrome-profile` to open it and waits up to 20 s; it never falls back to another machine's browser.
- Several asks can run at once: each process owns only the tabs it opened, and creating the tab group is serialised with a lock.
- The extension always makes a new window for Claude's tabs. On Hyprland (with a Lua config) the kit keeps that window out of
  sight, past the corner of a monitor, and closes it after the ask. It comes on screen only for a page you must act on, or
  when a link you click meanwhile opens in it (Chrome puts links in its newest window). A Chrome window the kit had to open to reach a profile is treated the same way.
- Elsewhere the window is visible. The kit does not close the group's last tab, because that closes the window and the next
  ask would open a new one: it leaves that tab on a blank page, and the next ask uses it if it is still blank.
- It never triggers alert, confirm or prompt dialogs, and opens only http and https URLs without credentials in them.
- Tokens, keys and codes in URLs it reports are masked. Screenshots are files; only the path goes to the model.
- The MCP server is killed when it stops answering, after 10 minutes idle, and when the process ends.

What the model reads is the text of pages you are signed in to. Ask it about pages you are willing to send to the
investigator model you configured.

## Test

```sh
node --test test/                 # a fake MCP server, no browser
ask-kit kit test chrome           # the bench, against your real Chrome
```
