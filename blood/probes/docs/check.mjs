import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { chromium, firefox, webkit } from "playwright";
import site from "../../../docs/site.ts";

const { values, positionals } = parseArgs({
  options: { internals: { type: "boolean" } },
  allowPositionals: true,
});
assert.equal(positionals.length, 1, "Pass the origin of the local docs preview");
const { origin, hostname } = new URL(positionals[0]);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(hostname), "Use a local preview");
const root = "/" + site.slug;
const menu = 'nav[aria-label="Programming language"]';
const pages = [];
for (const category of site.categories) {
  if (category.private && !values.internals) continue;
  for (const link of category.sections.flatMap((section) => section.links)) {
    const pair = site.languages.map(({ slug, label, contentDirectory }, index) => {
      const file = link.slugByLanguage?.[slug] ?? link.slug;
      const path = root + (index ? "/" + slug : "") + "/" + file;
      const source = new URL((contentDirectory ?? ".") + "/" + file + ".md", site.root);
      const title = readFileSync(source, "utf8").match(/^# .+$/m)?.[0];
      assert.ok(title, "Missing title in " + source.pathname);
      return { path, title, label };
    });
    for (const page of pair) {
      pages.push({ ...page, others: pair.filter((other) => other !== page) });
    }
  }
}

async function checkPages(page) {
  await page.goto(origin + pages[0].path);
  const counts = await page.evaluate(async ({ pages, menu, root }) => {
    const ids = new Map();
    const links = [];
    const styles = new Set();
    const check = (test, message) => {
      if (!test) throw new Error(message);
    };
    for (const { path, label, title, others } of pages) {
      const url = new URL(path, location.origin);
      const html = await fetch(url);
      check(html.ok, path + " returned " + html.status);
      const doc = new DOMParser().parseFromString(await html.text(), "text/html");
      check(doc.querySelector("article h1"), path + " has no article title");
      const style = doc.querySelector('link[rel="stylesheet"]')?.getAttribute("href");
      check(style, path + " has no stylesheet");
      styles.add(new URL(style, url).href);
      const md = doc.querySelector('link[rel="alternate"][type="text/markdown"]')?.getAttribute("href");
      check(md && new URL(md, url).pathname === path + ".md", path + " has the wrong Markdown address");
      const response = await fetch(path + ".md");
      const text = await response.text();
      check(response.ok && text.includes(title), path + " has no matching Markdown title");
      const tabs = [...doc.querySelectorAll(menu + " a")];
      check(tabs.some((a) => a.hasAttribute("aria-current") && a.textContent.trim() === label),
        path + " did not select " + label);
      for (const other of others) {
        check(tabs.some((a) => a.textContent.trim() === other.label && a.getAttribute("href") === other.path),
          path + " has no switch to " + other.path);
        check(text.includes(other.path + ".md"), path + ".md has no switch to " + other.path + ".md");
      }
      ids.set(path, new Set([...doc.querySelectorAll("[id]")].map((el) => el.id)));
      for (const link of doc.querySelectorAll("article a[href], " + menu + " a[href]")) {
        const to = new URL(link.getAttribute("href"), url);
        if (to.origin === location.origin && to.pathname.startsWith(root + "/")) links.push({ path, to });
      }
    }
    for (const style of styles) check((await fetch(style)).ok, "Missing stylesheet " + style);
    for (const { path, to } of links) {
      const target = to.pathname.replace(/\/$/, "");
      check(ids.has(target), path + " links to missing page " + target);
      if (to.hash) {
        check(ids.get(target).has(decodeURIComponent(to.hash.slice(1))), path + " links to missing heading " + to.href);
      }
    }
    return { pages: ids.size, links: links.length, headings: links.filter(({ to }) => to.hash).length };
  }, { pages, menu, root });
  console.log("Checked HTML and Markdown", counts);
}

// The outgoing links can still receive clicks during the first frame of a scroll.
async function switchFor(page, language, compact = false) {
  const handle = await page.waitForFunction(({ menu, language, compact }) => {
    if (document.documentElement.scrollWidth > innerWidth) return false;
    const navs = [...document.querySelectorAll(menu)];
    const reachable = navs.filter((nav) => {
      if (nav.inert || Number(getComputedStyle(nav).opacity) < 0.9) return false;
      return [...nav.querySelectorAll("a")].every((link) => {
        const box = link.getBoundingClientRect();
        return box.width && link.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      });
    });
    if (reachable.length !== 1) return false;
    if (reachable[0].matches(".docs-nav-language-logos, .docs-header-languages") !== compact) return false;
    const selected = reachable[0].querySelector("a[aria-current]");
    return selected?.textContent.trim() === language && navs.indexOf(reachable[0]) + 1;
  }, { menu, language, compact });
  const index = await handle.jsonValue();
  await handle.dispose();
  return page.locator(menu).nth(index - 1);
}

async function navigate(page, width) {
  const base = origin + root;
  const steps = base + "/core/steps";
  const blood = base + "/blood/core/steps";
  await page.setViewportSize({ width, height: 720 });
  // Back and the keyboard can change the URL before the article module loads.
  const example = (name) => page.locator("article").filter({ hasText: name }).first().waitFor();
  await page.goto(blood, { waitUntil: "networkidle" });
  await example("deploy_site");
  await switchFor(page, "Blood");
  await page.mouse.move(width / 2, 400);
  await page.evaluate(() => scrollTo(0, 620));
  await page.waitForFunction(() => scrollY > 200);
  const compact = await switchFor(page, "Blood", true);
  await compact.getByRole("link", { name: "TypeScript" }).click();
  await page.waitForURL(steps);
  await example("deploySite");
  await page.waitForFunction(() => scrollY === 0);
  const tabs = await switchFor(page, "TypeScript");
  const link = tabs.getByRole("link", { name: "Blood" });
  await link.focus();
  assert.ok(await link.evaluate((a) => document.activeElement === a), "Blood link lost keyboard focus");
  await page.keyboard.press("Enter");
  await page.waitForURL(blood);
  await example("deploy_site");
  await page.reload({ waitUntil: "networkidle" });
  await example("deploy_site");
  await switchFor(page, "Blood");
  await page.goBack();
  await page.waitForURL(steps);
  await example("deploySite");
  await switchFor(page, "TypeScript");

  await page.goto(base + "/core/moving-to-blood", { waitUntil: "networkidle" });
  const guide = await switchFor(page, "TypeScript");
  await guide.getByRole("link", { name: "Blood" }).click();
  await page.waitForURL(base + "/blood/core/moving-from-typescript");
  await page.locator("article h1").filter({ hasText: "Moving from TypeScript" }).waitFor();
  await switchFor(page, "Blood");
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForURL(base + "/blood/" + site.defaultSlug);
}

for (const engine of [chromium, firefox, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    if (engine === chromium) await checkPages(page);
    for (const width of [1280, 800, 390, 320]) {
      await navigate(page, width);
      assert.deepEqual(errors, []);
      console.log(engine.name(), width, "passed");
    }
  } finally {
    await browser.close();
  }
}
