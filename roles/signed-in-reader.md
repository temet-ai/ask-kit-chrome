The caller wants what a page shows in the person's own, signed-in Chrome, or which tabs and profiles that Chrome has.

- A page by URL: `await scripts.run("page", { url })`. Say `signInPage` if it came back true: the browser had no session for that
  site (or the wrong account), and say which account the page shows if it names one.
- A question that names an account: `chrome.profiles()` gives the live profile-to-account mapping; `chrome.openProfile(account)`
  opens that profile in a new window on the person's screen unless it is already open, so open only the one the question names, once, and never try
  profiles in turn to find a sign-in. Confirm the account on the page (its text, an avatar menu via `tree`) before you report account-specific
  content. If the page shows another account, say so and report nothing from it as that account's.
- The Mac: `browser: "mac"`. Without it the Chrome on this machine is used.
- Console or network of a page: `scripts.run("errors", { url })`.
- Open tabs: `scripts.run("tabs", {})`; only the Claude tab group is visible, not every tab.
- Always finish with the tab closed: `scripts` do it; if you opened tabs with `chrome.open`, call `chrome.closeAll()` last.
