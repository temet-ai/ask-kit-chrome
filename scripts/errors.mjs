export const meta = {
  purpose:
    "Open a URL in the person's own Chrome in a new tab, load it, reload it with console and network capture on, and report the console errors and warnings and the failed or non-2xx requests matching an optional pattern. Closes the tab.",
  params: {
    url: "the page",
    browser: 'which Chrome: omit for this machine; "mac" for the Mac',
    pattern: "regex for console messages (default: all)",
    urlPattern: "substring for network requests (default: all)",
    onlyErrors: "true for console errors only",
  },
  returns: "{url, finalUrl, title, console, network}",
  example: 'await scripts.run("errors", { url: "https://example.com", onlyErrors: true })',
};

export default async function ({ chrome }, { url, browser, pattern, urlPattern, onlyErrors } = {}) {
  if (!url) throw new Error('give a url, for example scripts.run("errors", { url: "https://example.com" })');
  if (browser) await chrome.use(browser);
  const r = await chrome.open(url, { text: false });
  try {
    // capture starts when first asked for a tab, so the first call attaches and reloads the kit's own tab
    const consoleOut = await chrome.console(r.tabId, { pattern, onlyErrors, reload: true });
    const net = await chrome.network(r.tabId, { urlPattern });
    return { url: r.requested, finalUrl: r.finalUrl, title: r.title, console: consoleOut.messages, network: net.requests };
  } finally {
    await chrome.close(r.tabId).catch(() => {});
  }
}
