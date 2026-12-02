// One retry for a QA run's network failures and the edge's 404s (scripts/lib/qa-retry.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { gotoWithRetry, isEdgePlaceholder, isTransientLoadError, transientAudits } from "../lib/qa-retry.mjs";

const timeout = Object.assign(new Error('page.goto: Timeout 30000ms exceeded.\nwaiting for navigation until "load"'), { name: "TimeoutError" });

test("a page load that timed out is loaded once more, and the retry is reported", async () => {
  const calls = [];
  const notes = [];
  const flaky = { goto: async (url) => { calls.push(url); if (calls.length === 1) throw timeout; return { ok: () => true }; } };
  const res = await gotoWithRetry(flaky, "http://localhost/contact", { waitUntil: "load" }, (n) => notes.push(n));
  assert.equal(res.ok(), true);
  assert.equal(calls.length, 2);
  assert.match(notes[0], /\/contact: page.goto: Timeout 30000ms exceeded\.; loading it once more/);
  // Twice in a row still fails, and any other error isn't retried.
  const dead = { goto: async () => { throw timeout; } };
  await assert.rejects(gotoWithRetry(dead, "http://localhost/", {}), /Timeout/);
  let n = 0;
  const broken = { goto: async () => { n++; throw new Error("Cannot navigate to invalid URL"); } };
  await assert.rejects(gotoWithRetry(broken, "nope", {}), /invalid URL/);
  assert.equal(n, 1);
  assert.ok(isTransientLoadError(new Error("page.goto: net::ERR_CONNECTION_RESET at https://example.com/")));
});

test("a Lighthouse run is redone only when a fetch failed or the page didn't load", () => {
  const audit = (id, extra) => ({ id, score: 0, scoreDisplayMode: "binary", ...extra });
  assert.deepEqual(transientAudits({ audits: { "robots-txt": audit("robots-txt", { explanation: "Fetch of robots.txt failed" }) } }), ["robots-txt: Fetch of robots.txt failed"]);
  assert.deepEqual(transientAudits({ audits: { "robots-txt": audit("robots-txt", { displayValue: "Request for robots.txt returned HTTP status: 503" }) } }), ["robots-txt: Request for robots.txt returned HTTP status: 503"]);
  assert.deepEqual(transientAudits({ runtimeError: { code: "NO_FCP", message: "The page did not paint any content." }, audits: {} }), ["NO_FCP: The page did not paint any content."]);
  // A real finding (a missing label, a 404 robots.txt marked not applicable, a pass) runs once.
  assert.deepEqual(transientAudits({ audits: { label: audit("label", { explanation: "" }), "robots-txt": { id: "robots-txt", score: 1 }, "is-crawlable": { id: "is-crawlable", score: null, scoreDisplayMode: "notApplicable" } } }), []);
});

// Cloudflare's page for a hostname its edge doesn't route yet (the live self-test's editing site, 2026-12-02).
const PLACEHOLDER = "<title>There is nothing here yet</title><h1>There is nothing here yet</h1><p>If you expect something to be here, it may take some time. Please check back again later.</p>";
const response = (url, status, body = "") => ({ url: () => url, status: () => status, text: async () => body, ok: () => status >= 200 && status < 300 });
// A page that plays one list of responses per load (the first is the document) and returns the document's.
function edgePage(loads) {
  const listeners = new Set();
  const page = {
    calls: 0,
    on: (event, fn) => event === "response" && listeners.add(fn),
    off: (event, fn) => listeners.delete(fn),
    listeners,
    goto: async () => {
      const responses = loads[Math.min(page.calls++, loads.length - 1)];
      for (const r of responses) for (const fn of listeners) fn(r);
      return responses[0];
    },
  };
  return page;
}

test("a load that met Cloudflare's placeholder is loaded once more after a pause, and the retry names it", async () => {
  const notes = [];
  const page = edgePage([
    [response("https://site.example.com/", 404, PLACEHOLDER)],
    [response("https://site.example.com/", 200, "<h1>Example Co</h1>")],
  ]);
  const res = await gotoWithRetry(page, "https://site.example.com/", { waitUntil: "load" }, (n) => notes.push(n), { wait: 0 });
  assert.equal(res.status(), 200);
  assert.equal(page.calls, 2);
  assert.match(notes[0], /\/ answered Cloudflare's "There is nothing here yet"; loading it once more in 0 s/);
  assert.equal(page.listeners.size, 0, "the listener is removed");
  // Twice in a row: the second answer stands, and the "loads" check fails on it.
  const stuck = edgePage([[response("https://site.example.com/", 404, PLACEHOLDER)]]);
  const again = await gotoWithRetry(stuck, "https://site.example.com/", {}, () => {}, { wait: 0 });
  assert.equal(again.status(), 404);
  assert.equal(stuck.calls, 2);
});

test("a 404 for a file the build has is retried; the site's own 404s and other hosts' are not", async () => {
  const inBuild = (p) => p === "/_astro/PageTitle.abc123.css";
  const notes = [];
  const page = edgePage([
    [response("https://site.example.com/contact", 200, "<h1>Contact</h1>"), response("https://site.example.com/_astro/PageTitle.abc123.css", 404, "")],
    [response("https://site.example.com/contact", 200, "<h1>Contact</h1>"), response("https://site.example.com/_astro/PageTitle.abc123.css", 200, "")],
  ]);
  await gotoWithRetry(page, "https://site.example.com/contact", {}, (n) => notes.push(n), { inBuild, wait: 0 });
  assert.equal(page.calls, 2);
  assert.match(notes[0], /\/_astro\/PageTitle\.abc123\.css answered 404 but is in the build/);
  // The site's own 404 page, a file the build lacks, and another host's 404 are answers: loaded once.
  for (const responses of [
    [response("https://site.example.com/missing", 404, "<h1>Page not found</h1><p>There is nothing here yet.</p>")],
    [response("https://site.example.com/", 200, "ok"), response("https://site.example.com/_astro/gone.css", 404, "")],
    [response("https://site.example.com/", 200, "ok"), response("https://challenges.cloudflare.com/x.js", 404, PLACEHOLDER)],
  ]) {
    const once = edgePage([responses]);
    await gotoWithRetry(once, responses[0].url(), {}, () => assert.fail("no retry"), { inBuild, wait: 0 });
    assert.equal(once.calls, 1);
  }
  assert.ok(isEdgePlaceholder(404, PLACEHOLDER));
  assert.ok(!isEdgePlaceholder(200, PLACEHOLDER));
});
