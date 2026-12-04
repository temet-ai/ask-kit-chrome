export const meta = {
  purpose: "Which Chrome browsers are connected (this machine's and the Mac's), which is selected, and which tabs are open in the Claude tab group; plus the Chrome profile-to-account mapping.",
  params: { browser: 'which Chrome: omit for this machine; "mac" for the Mac', profiles: "true to include the profile-to-account mapping" },
  returns: "{selected, browsers, tabs, profiles?}",
  example: 'await scripts.run("tabs", {})',
};

export default async function ({ chrome }, { browser, profiles } = {}) {
  if (browser) await chrome.use(browser);
  const b = await chrome.browsers();
  const t = await chrome.tabs();
  const out = { selected: b.selected, browsers: b.browsers, tabs: t.tabs, note: t.note };
  if (profiles) out.profiles = (await chrome.profiles().catch((e) => ({ text: `unavailable: ${e.message}` }))).text;
  return out;
}
