// The tab bar along the bottom of the site's pages (journal, league, lessons), so every page has a
// way home to the phone app and to the others. Sized for phones: 56px tall tabs, big tap targets,
// clear of the gesture bar.

export type SitePage = "journal" | "league" | "lessons";

const ICON = {
  home: '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>',
  journal: '<path d="M6 4h12v16H6zM9 8h6M9 12h6M9 16h4"/>',
  league: '<path d="M7 4h10v4a5 5 0 01-10 0zM12 13v4M8 20h8"/>',
  lessons: '<path d="M4 6l8-3 8 3-8 3zM7 8v5c0 2 2.5 3 5 3s5-1 5-3V8"/>',
};

const TABS: [key: keyof typeof ICON, label: string, href: string][] = [
  ["home", "Home", "app/"],
  ["journal", "Journal", "index.html"],
  ["league", "League", "league.html"],
  ["lessons", "Lessons", "lessons.html"],
];

/** CSS for the bar; pages put it in their <style>. */
export const SITE_NAV_CSS = `
body { padding-bottom: calc(72px + env(safe-area-inset-bottom)); }
.sitenav { position:fixed; left:0; right:0; bottom:0; z-index:10; display:flex; justify-content:center;
  background:#111827; border-top:1px solid #1f2937; padding-bottom:env(safe-area-inset-bottom); }
.sitenav a { flex:1; max-width:160px; display:flex; flex-direction:column; align-items:center; gap:2px;
  padding:8px 2px; min-height:56px; color:#9ca3af; text-decoration:none; font-size:12px; }
.sitenav a[aria-current="page"] { color:#60a5fa; font-weight:600; }
.sitenav a:focus-visible { outline:2px solid #60a5fa; outline-offset:-4px; }
.sitenav svg { width:24px; height:24px; fill:none; stroke:currentColor; stroke-width:2;
  stroke-linecap:round; stroke-linejoin:round; }
`;

/** The bar itself; pages put it just before </body>. */
export function siteNav(current: SitePage): string {
  const links = TABS.map(
    ([key, label, href]) =>
      `<a href="${href}"${key === current ? ' aria-current="page"' : ""}><svg viewBox="0 0 24 24" aria-hidden="true">${ICON[key]}</svg><span>${label}</span></a>`,
  ).join("");
  return `<nav class="sitenav" aria-label="Pages">${links}</nav>`;
}
