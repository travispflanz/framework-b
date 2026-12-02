// One retry for what the network, not the site, gets wrong during a QA run. Production QA on a test site failed twice
// on one page before passing unchanged (2026-11-25): a page load that timed out waiting for "load" (a form page also
// loads Turnstile from Cloudflare), and Lighthouse's robots-txt audit, while robots.txt answered 200 in under a second
// and three more Lighthouse runs on the page passed it. A real fault happens again on the retry and still fails;
// every retry is printed, so a flaky page is seen.
//
// The edge, too: a Worker's first minute or two on workers.dev. The live self-test's editing site (2026-12-02) passed
// its health check 21 s after the deploy, then, 54 to 75 s after it, got Cloudflare's own "There is nothing here yet"
// page for / at one width and 404s for two of the build's own /_astro files on another page, while every other load
// of the same pages passed. So a load that met Cloudflare's placeholder, or a 404 for a file the build has, is loaded
// once more after a pause. A site's own 404 page and a file the build lacks are the site's answer and are not retried.
// Only responses up to the "load" event are watched: a 404 after it (a lazy image, a late fetch) is the page's.

import { statSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";

// A page load that failed on the way (a timeout or a network error), not a page that answered.
export const isTransientLoadError = (e) => e?.name === "TimeoutError" || /Timeout \d+ms exceeded|net::ERR_/.test(String(e?.message || ""));

const firstLine = (s) => String(s || "").split("\n")[0].trim();

// Cloudflare's placeholder for a hostname its edge doesn't route yet (seen on a new Worker's workers.dev address).
export const isEdgePlaceholder = (status, body) =>
  status === 404 && /There is nothing here yet/i.test(body || "") && /may take some time/i.test(body || "");

// How long to wait before loading a page again after the edge's 404s: the self-test's ran on for at least 54 s after
// a passing health check, so the retry waits half a minute more.
export const EDGE_WAIT = 30_000;

// A run's edge retries. A fault that stays (the placeholder on every page, a bundle the deploy lacks) would otherwise
// cost a wait on every load, past the preview check's job and token time; after these, the edge's 404s stand.
export const EDGE_RETRIES = 3;
export const edgeBudget = (n = EDGE_RETRIES) => ({ left: n });

// Whether a URL path names a file in the build output (`dist` or `dist/client`); never a folder or a path outside it.
export const inBuildOf = (dist) => (pathname) => {
  try {
    const file = join(dist, decodeURIComponent(pathname));
    const rel = relative(dist, file);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

// Listens to a page's responses (Playwright or Puppeteer) while it loads: same-origin 404s that are Cloudflare's
// placeholder or a file the build has (`inBuild(pathname)`). `settle()` returns the reasons and starts over.
function watchEdge(page, url, inBuild) {
  if (typeof page?.on !== "function") return { settle: async () => [], stop: () => {} };
  const origin = new URL(url).origin;
  let seen = [];
  let pending = [];
  const listen = (r) => {
    if (r.status() !== 404) return;
    let where;
    try { where = new URL(r.url()); } catch { return; }
    if (where.origin !== origin) return;
    if (inBuild(where.pathname)) { seen.push(`${where.pathname} answered 404 but is in the build`); return; }
    pending.push(Promise.resolve().then(() => r.text()).then((body) => {
      if (isEdgePlaceholder(404, body)) seen.push(`${where.pathname} answered Cloudflare's "There is nothing here yet"`);
    }).catch(() => {}));
  };
  page.on("response", listen);
  return {
    async settle() {
      await Promise.all(pending);
      const out = [...new Set(seen)];
      seen = [];
      pending = [];
      return out;
    },
    stop: () => (typeof page.off === "function" ? page.off("response", listen) : page.removeListener?.("response", listen)),
  };
}

// page.goto, loaded once more after a transient failure or the edge's 404s (above). One retry, whatever the reason.
// Before it the page goes to about:blank, so the second load is a real one (the same URL with a #fragment would
// otherwise only scroll) and the first page's late console messages end; then `note` hears about the retry, so a
// caller can drop what it collected from the first load.
export async function gotoWithRetry(page, url, options, note = () => {}, { inBuild = () => false, wait = EDGE_WAIT, budget = { left: Infinity } } = {}) {
  const edge = watchEdge(page, url, inBuild);
  const leave = () => Promise.resolve().then(() => page.goto("about:blank")).catch(() => {});
  try {
    let res;
    try {
      res = await page.goto(url, options);
    } catch (e) {
      if (!isTransientLoadError(e)) throw e;
      await leave();
      note(`${url}: ${firstLine(e.message)}; loading it once more`);
      return await page.goto(url, options);
    }
    const why = await edge.settle();
    if (!why.length || budget.left <= 0) return res;
    budget.left--;
    await leave();
    note(`${url}: ${why.join("; ")}; loading it once more in ${Math.round(wait / 1000)} s`);
    await new Promise((r) => setTimeout(r, wait));
    return await page.goto(url, options);
  } finally {
    edge.stop();
  }
}

// Why a Lighthouse result is worth one more run: the page itself didn't load (a runtime error), or an audit failed
// because a fetch failed (robots.txt, in the case seen) or a server answered 5xx. Returns the reasons; none means keep it.
const FETCH = /fetch of .+ failed|failed to fetch|unable to (download|load|fetch)|net::ERR_|timed? ?out/i;
export function transientAudits(lhr) {
  if (lhr?.runtimeError) return [`${lhr.runtimeError.code || "runtime error"}: ${firstLine(lhr.runtimeError.message)}`];
  return Object.values(lhr?.audits || {})
    .filter((a) => (a.score !== null && a.score < 1) || a.scoreDisplayMode === "error")
    .filter((a) => FETCH.test(`${a.explanation || ""} ${a.errorMessage || ""}`) || /HTTP status: 5\d\d/.test(a.displayValue || ""))
    .map((a) => `${a.id}: ${firstLine(a.explanation || a.errorMessage || a.displayValue)}`);
}
