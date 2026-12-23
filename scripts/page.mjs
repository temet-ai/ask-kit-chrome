export const meta = {
  purpose:
    "For a page that needs the person's sign-in; a public page goes to `await ask.kit(\"browser\", question)` instead, also when the question says \"in Chrome\". Open a URL in a new tab of the person's own Chrome, read it (title, final URL, headings, text), optionally save a screenshot, and close the tab. The first thing to run for 'what does this logged-in page show'.",
  params: {
    url: "the page (https://...)",
    browser: 'which Chrome: omit for the one on this machine; "mac" for the Mac',
    textLimit: "characters of text to return, default 3000",
    shot: "true to save a screenshot and return its path",
    find: "plain words for elements to locate (e.g. 'the Billing tab'); returns up to 20 with refs",
  },
  returns: "{url, finalUrl, title, headings, text, screenshot?, found?, signInPage}",
  example: 'await scripts.run("page", { url: "https://example.com", shot: true })',
};

export default async function ({ chrome }, { url, browser, textLimit = 3000, shot, find } = {}) {
  if (!url) throw new Error('give a url, for example scripts.run("page", { url: "https://example.com" })');
  if (browser) await chrome.use(browser);
  const r = await chrome.open(url, { textLimit });
  try {
    const tree = await chrome.tree(r.tabId, { filter: "all", limit: 20000 }).catch(() => ({ tree: "" }));
    const headings = tree.tree.split("\n").filter((l) => /^\s*heading\b/.test(l)).slice(0, 12).map((l) => l.trim());
    const out = { url: r.requested, finalUrl: r.finalUrl, title: r.title, headings, text: r.text };
    out.signInPage = /\b(sign in|log in|login|sign-in)\b/i.test(`${r.title} ${(r.text ?? "").slice(0, 400)}`) || /(login|signin|accounts\.google|auth)/i.test(r.finalUrl);
    if (find) out.found = (await chrome.find(r.tabId, find)).result;
    if (shot) out.screenshot = (await chrome.screenshot(r.tabId, { scale: 0.6 })).path;
    return out;
  } finally {
    await chrome.close(r.tabId).catch(() => {});
  }
}
