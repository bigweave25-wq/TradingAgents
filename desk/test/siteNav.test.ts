import assert from "node:assert/strict";
import { test } from "node:test";
import { SITE_NAV_CSS, siteNav } from "../src/report/siteNav.ts";

test("every site page's tab bar leads home to the app and to the other pages", () => {
  for (const page of ["journal", "league", "lessons"] as const) {
    const nav = siteNav(page);
    for (const href of ["app/", "index.html", "league.html", "lessons.html"])
      assert.ok(nav.includes(`href="${href}"`));
    assert.equal(nav.match(/aria-current="page"/g)?.length, 1);
    assert.match(nav, />Home</);
  }
  assert.match(SITE_NAV_CSS, /position:fixed/);
  assert.match(SITE_NAV_CSS, /min-height:56px/);
});
