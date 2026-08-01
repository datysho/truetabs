// E2E suite for TrueTabs. Drives a real Chrome (for Testing) with the
// unpacked extension and verifies the behavior contracts:
//   dedup closes only fresh, user-shaped duplicate opens - never pinned;
//   stale tabs are archived (write-first), undoable, exclusions hold;
//   grouping touches only OUR groups, two strikes retire any fight;
//   breakers cap automation; the archive page and popup backends work.
//
// Deterministic time: automatic scans run through __ttTick({now}) with a
// clock override - no wall-clock waiting.
//
// Run: cd test && npm install && npm test   (HEADFUL=1 npm test to watch)

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.resolve(__dirname, "../extension");
// A real file:// page: duplicates of local pages are duplicates too.
const filePagePath = path.join(os.tmpdir(), "truetabs-e2e-page.html");
const TEST_TIMEOUT_MS = 60_000;
const GLOBAL_TIMEOUT_MS = 480_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- harness
let browser;
let baseUrl; // http://127.0.0.1:port
let altUrl; // http://localhost:port - a second "site" for cross-domain tests
// One registrable domain with REAL subdomains, which loopback cannot express:
// 127.0.0.1 and localhost are two families, not a family and its subdomain.
// Chrome resolves *.shop.test here through --host-resolver-rules and the
// fixture server answers on any Host. famUrl() -> http://shop.test:port,
// famUrl("console") -> http://console.shop.test:port.
let famUrl;
let currentStep = "";
const results = [];

const step = (label) => {
  currentStep = label;
};

function assert(condition, label) {
  if (!condition) throw new Error(`assert failed: ${label}`);
}

// ONLY="substring" npm test - run a single contract while chasing it.
const ONLY = process.env.ONLY || "";

async function test(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  currentStep = "(start)";
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`test timed out at step: ${currentStep}`)),
      TEST_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([fn(), timeout]);
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`FAIL  ${name}\n      ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(label, probe, timeoutMs = 8000, intervalMs = 150) {
  step(`waitFor ${label}`);
  const start = Date.now();
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${label}`);
    await sleep(intervalMs);
  }
}

let cachedWorker = null;

async function findSwTarget() {
  return browser.waitForTarget(
    (t) => t.type() === "service_worker" && t.url().endsWith("background.js"),
    { timeout: 20_000 },
  );
}

async function getWorker() {
  if (cachedWorker) return cachedWorker;
  const target = await findSwTarget();
  cachedWorker = await Promise.race([
    target.worker(),
    sleep(5000).then(() => {
      throw new Error("worker attach timed out");
    }),
  ]);
  return cachedWorker;
}

async function swEval(fn, ...args) {
  for (let attempt = 0; ; attempt++) {
    try {
      const worker = await getWorker();
      return await Promise.race([
        worker.evaluate(fn, ...args),
        sleep(15_000).then(() => {
          throw new Error("swEval timed out");
        }),
      ]);
    } catch (err) {
      cachedWorker = null; // worker may have been suspended; re-attach
      if (attempt >= 1) throw new Error(`swEval failed at "${currentStep}": ${err.message}`);
      await sleep(300);
    }
  }
}

const ui = (request) => swEval((r) => globalThis.__ttUiCall(r), request);

const forceSettle = () => swEval(() => globalThis.__ttForceSettle());

const createTab = (props) =>
  swEval(
    (p) =>
      new Promise((resolve) =>
        chrome.tabs.create(p, (tab) => {
          void chrome.runtime.lastError;
          resolve(tab ? { id: tab.id, windowId: tab.windowId } : null);
        }),
      ),
    props,
  );

const getTab = (tabId) =>
  swEval(
    (id) =>
      new Promise((resolve) =>
        chrome.tabs.get(id, (tab) => {
          void chrome.runtime.lastError;
          resolve(
            tab
              ? {
                  id: tab.id,
                  url: tab.url || tab.pendingUrl || "",
                  pinned: tab.pinned,
                  active: tab.active,
                  windowId: tab.windowId,
                  groupId: tab.groupId,
                  discarded: tab.discarded,
                }
              : null,
          );
        }),
      ),
    tabId,
  );

const queryTabs = (query = {}) =>
  swEval(
    (q) =>
      chrome.tabs
        .query(q)
        .then((tabs) =>
          tabs.map((t) => ({
            id: t.id,
            url: t.url || t.pendingUrl || "",
            pinned: t.pinned,
            active: t.active,
            windowId: t.windowId,
            groupId: t.groupId,
          })),
        ),
    query,
  );

const countTabsWith = async (marker) =>
  (await queryTabs()).filter((t) => t.url.includes(marker)).length;

// Open a content tab the way a user-shaped navigation lands: create blank
// (the blank commit does not spend freshness), then navigate. Chrome commits
// API navigations as "link" - the classifier sees them exactly like a user
// link click, so the REAL dedup/grouping path runs, no simulation needed.
async function openViaCommit(url, { windowId, active = true } = {}) {
  const tab = await createTab({ url: "about:blank", windowId, active });
  await swEval(
    (tabId, u) =>
      new Promise((resolve) =>
        chrome.tabs.update(tabId, { url: u }, () => {
          void chrome.runtime.lastError;
          resolve();
        }),
      ),
    tab.id,
    url,
  );
  await waitFor(`tab ${tab.id} at ${url}`, async () => {
    const t = await getTab(tab.id);
    return t === null ? { gone: true } : t.url === url ? t : null;
  });
  await sleep(150); // let the commit job drain through the queue
  return tab;
}

// Between tests: close every http(s) tab and clear per-session engine state
// (NOT the settle flag) so each test builds its own world.
async function resetWorld() {
  await swEval(async () => {
    // The reset rearranges the world BY HAND - blank juggling included - and
    // the engine must not co-manage it: the blank-collapse trigger and the
    // reset's own keep-one-blank rule would each close the other's survivor
    // (a race that can empty the window entirely). Pause automation for the
    // duration; the cleanup below lifts the pause with the other session keys.
    await chrome.storage.session.set({ pausedUntil: Date.now() + 10_000 });
    // Deterministic time is the suite's contract (__ttTick drives every
    // scan): the REAL minute alarm firing mid-test is uncontrolled - its job
    // refreshes the engine-activity stamp and blind-windows the drag
    // detector for ~1s, a phase-dependent landmine that moves with every
    // upstream edit. Kill it; ensureAlarm only re-arms on install/startup.
    await new Promise((r) => chrome.alarms.clear("tt-tick", () => r()));
    // Keep the browser alive: a sweep may have closed the initial blank tab,
    // and emptying the last window would take the whole window down.
    const wins = (await chrome.windows.getAll({ windowTypes: ["normal"] })).filter(
      (w) => !w.incognito,
    );
    if (!wins.length) {
      await new Promise((r) => chrome.windows.create({ url: "about:blank" }, () => r()));
    } else {
      await new Promise((r) =>
        chrome.tabs.create({ url: "about:blank", windowId: wins[0].id, active: false }, () => {
          void chrome.runtime.lastError;
          r();
        }),
      );
    }
    const tabs = await chrome.tabs.query({});
    const blanks = tabs.filter((t) => !/^https?:/.test(t.url || t.pendingUrl || ""));
    const victims = [
      ...tabs.filter((t) => /^https?:/.test(t.url || t.pendingUrl || "")),
      ...blanks.slice(1), // keep exactly one blank per run - a clean world
    ];
    for (const t of victims) {
      if (t.pinned) {
        await new Promise((r) => chrome.tabs.update(t.id, { pinned: false }, () => r()));
      }
      await new Promise((r) =>
        chrome.tabs.remove(t.id, () => {
          void chrome.runtime.lastError;
          r();
        }),
      );
    }
    await chrome.storage.session.remove([
      "strikes",
      "dedupRecent",
      "ourGroups",
      "selfOps",
      "selfClosed",
      "closeLedger",
      "createLedger",
      "closeAllowance",
      "createAllowance",
      "blankCloseLedger",
      "blankCloseAllowance",
      "pausedUntil",
      "breakerNotifiedAt",
      "mismatchIdx",
      "splitSettle",
    ]);
    await chrome.storage.local.remove(["ourGroupSigs", "lastBatch", "counters"]);
    const { archive } = await chrome.storage.local.get("archive");
    if (archive) {
      archive.entries = [];
      await chrome.storage.local.set({ archive });
    }
  });
  await forceSettle();
  await sleep(200);
}

const tabState = (tabId) =>
  swEval(async (key) => (await chrome.storage.session.get(key))[key] ?? null, `t${tabId}`);

const archiveEntries = () =>
  swEval(async () => {
    const { archive } = await chrome.storage.local.get("archive");
    return archive ? archive.entries : [];
  });

// ----------------------------------------------------------------- server
function startServer() {
  const server = http.createServer((req, res) => {
    const name = req.url.replace(/\W/g, "") || "index";
    // /pip* pages open a Document Picture-in-Picture window on click - the
    // overlay Google Meet opens by itself when the user leaves the call tab
    // while somebody presents. requestWindow needs a real user gesture.
    const pipScript = req.url.startsWith("/pip")
      ? `<script>
           document.body.addEventListener("click", async () => {
             try {
               const w = await documentPictureInPicture.requestWindow({width: 320, height: 200});
               w.document.body.textContent = "call mini window";
               window.__pipOk = true;
             } catch (e) { window.__pipErr = String(e); }
           });
         </script>`
      : "";
    const respond = () => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>page-${name}</title></head>` +
          `<body style="height:100vh;margin:0">page ${name}${pipScript}</body></html>`,
      );
    };
    // /slow* pages take 1.5s to respond: lets tests prove that pre-commit
    // dedup acts BEFORE the page load, not after it.
    if (req.url.startsWith("/slow")) setTimeout(respond, 1500);
    else respond();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// ------------------------------------------------------------------ tests
async function main() {
  fs.writeFileSync(
    filePagePath,
    "<!doctype html><html><head><title>page-localFile</title></head><body>local</body></html>",
  );
  const server = await startServer();
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
  altUrl = `http://localhost:${port}`;
  famUrl = (sub) => `http://${sub ? `${sub}.` : ""}shop.test:${port}`;

  browser = await puppeteer.launch({
    headless: !process.env.HEADFUL,
    args: [
      `--disable-extensions-except=${EXTENSION_DIR}`,
      `--load-extension=${EXTENSION_DIR}`,
      "--no-first-run",
      "--no-default-browser-check",
      // The subdomain fixtures resolve to the same loopback fixture server.
      "--host-resolver-rules=MAP *.shop.test 127.0.0.1,MAP shop.test 127.0.0.1",
    ],
  });

  const globalWatchdog = setTimeout(() => {
    console.error("GLOBAL TIMEOUT - aborting");
    process.exit(2);
  }, GLOBAL_TIMEOUT_MS);

  // Collect service worker errors for the whole run.
  const swErrors = [];
  {
    const swTarget = await findSwTarget();
    const session = await swTarget.createCDPSession();
    await session.send("Runtime.enable");
    await session.send("Log.enable");
    session.on("Log.entryAdded", (event) => {
      const text = event.entry?.text || "";
      if (/Unchecked runtime\.lastError|Uncaught \(in promise\)/.test(text)) {
        swErrors.push(text);
      }
    });
    session.on("Runtime.exceptionThrown", (event) => {
      const text =
        event.exceptionDetails?.exception?.description || event.exceptionDetails?.text || "";
      swErrors.push(`exception: ${text.split("\n")[0]}`);
    });
  }

  await test("boot: defaults, alarm registered, settle passes", async () => {
    step("read state");
    const state = await ui({ type: "ui:getState" });
    assert(state.settings.dedupAuto === true, "dedupAuto default on");
    assert(state.settings.dedupScope === "window", "dedupScope default window");
    assert(state.settings.archiveAfter === "24h", "archiveAfter default 24h");
    assert(state.settings.autoGroup === "site", "autoGroup default site");
    assert(state.settings.smartEngine === "off", "smart off by default");
    assert(state.settings.sortGroups === "off" && state.settings.sortTabs === "off", "sort off by default");
    step("alarm");
    const alarm = await swEval(
      () => new Promise((resolve) => chrome.alarms.get("tt-tick", (a) => resolve(a || null))),
    );
    assert(alarm && alarm.periodInMinutes === 1, "tt-tick alarm registered");
    step("settle");
    await waitFor("settled", async () => (await ui({ type: "ui:getState" })).settled);
  });

  await test("url identity: tracking params, slash, case, ?v=, spa hash", async () => {
    const norm = (u) => swEval((x) => globalThis.__ttNormalizeUrl(x), u);
    assert(
      (await norm("https://Ex.COM/a/?utm_source=x&b=2")) === (await norm("https://ex.com/a?b=2")),
      "utm stripped, slash+case folded",
    );
    assert(
      (await norm("https://youtube.com/watch?v=1")) !== (await norm("https://youtube.com/watch?v=2")),
      "?v= significant",
    );
    assert(
      (await norm("https://ex.com/a#section")) === (await norm("https://ex.com/a")),
      "anchor hash stripped",
    );
    assert(
      (await norm("https://ex.com/a#/route")) !== (await norm("https://ex.com/a#/other")),
      "spa hash kept",
    );
    assert((await norm("chrome://settings")) === null, "chrome:// never participates");
    assert(
      (await norm("https://ex.com/a?b=2&a=1")) === (await norm("https://ex.com/a?a=1&b=2")),
      "query order folded",
    );
  });

  await test("classifier: redirects, form posts, reloads, back/forward, subframes ignored", async () => {
    const classify = (details) => swEval((d) => globalThis.__ttClassifyCommit(d), details);
    const base = { frameId: 0, transitionQualifiers: [] };
    assert((await classify({ ...base, transitionType: "link" })) === "link", "link");
    assert((await classify({ ...base, transitionType: "typed" })) === "address", "typed");
    assert(
      (await classify({ ...base, transitionType: "auto_bookmark" })) === "bookmark",
      "bookmark",
    );
    assert(
      (await classify({ ...base, transitionType: "link", transitionQualifiers: ["server_redirect"] })) ===
        null,
      "server redirect ignored",
    );
    assert(
      (await classify({ ...base, transitionType: "link", transitionQualifiers: ["client_redirect"] })) ===
        null,
      "client redirect ignored",
    );
    assert((await classify({ ...base, transitionType: "form_submit" })) === null, "form post");
    assert((await classify({ ...base, transitionType: "reload" })) === null, "reload");
    assert(
      (await classify({ ...base, transitionType: "link", transitionQualifiers: ["forward_back"] })) ===
        null,
      "back/forward",
    );
    assert(
      (await classify({ ...base, frameId: 1, transitionType: "link" })) === null,
      "subframe",
    );
    assert(
      (await classify({ ...base, transitionType: "auto_toplevel" })) === null,
      "extension-created tabs (auto_toplevel) never dedup",
    );
  });

  await test("dedup: duplicate open closes itself, survivor focused (same window)", async () => {
    await resetWorld();
    const first = await openViaCommit(`${baseUrl}/dupA`, { active: false });
    const dupe = await openViaCommit(`${baseUrl}/dupA`, { active: true });
    await waitFor("duplicate closed", async () => (await getTab(dupe.id)) === null);
    const survivor = await getTab(first.id);
    assert(survivor, "survivor alive");
    await waitFor("survivor focused", async () => (await getTab(first.id)).active);
    const state = await ui({ type: "ui:getState" });
    assert(state.counts.dedupedToday >= 1, "counter bumped");
  });

  await test("dedup: background duplicate closes silently, no focus steal", async () => {
    await resetWorld();
    const anchor = await openViaCommit(`${baseUrl}/dupBg`, { active: false });
    const focus = await openViaCommit(`${baseUrl}/focusHolder`, { active: true });
    const dupe = await openViaCommit(`${baseUrl}/dupBg`, { active: false });
    await waitFor("bg duplicate closed", async () => (await getTab(dupe.id)) === null);
    assert((await getTab(anchor.id)) !== null, "anchor alive");
    assert((await getTab(focus.id)).active, "focus unchanged");
  });

  await test("dedup: pinned may be the focus target but NEVER the victim", async () => {
    await resetWorld();
    const pinnedTab = await openViaCommit(`${baseUrl}/pinnedPage`, { active: false });
    await swEval(
      (id) => new Promise((r) => chrome.tabs.update(id, { pinned: true }, () => r())),
      pinnedTab.id,
    );
    // new duplicate of the pinned page: the new tab closes, pinned survives
    const dupe = await openViaCommit(`${baseUrl}/pinnedPage`, { active: true });
    await waitFor("dupe of pinned closed", async () => (await getTab(dupe.id)) === null);
    assert((await getTab(pinnedTab.id)).pinned, "pinned survivor alive");
    // a PINNED tab is never a victim: pin a blank tab FIRST, then navigate it
    // onto a page that already exists elsewhere - it must stay open.
    const second = await openViaCommit(`${baseUrl}/pinnedPage2`, { active: false });
    const prePinned = await createTab({ url: "about:blank", active: false });
    await swEval(
      (id) => new Promise((r) => chrome.tabs.update(id, { pinned: true }, () => r())),
      prePinned.id,
    );
    await swEval(
      (tabId, u) =>
        new Promise((resolve) =>
          chrome.tabs.update(tabId, { url: u }, () => {
            void chrome.runtime.lastError;
            resolve();
          }),
        ),
      prePinned.id,
      `${baseUrl}/pinnedPage2`,
    );
    await sleep(700);
    assert((await getTab(prePinned.id)) !== null, "pinned copy never closed");
    assert((await getTab(second.id)) !== null, "regular copy untouched");
  });

  await test("dedup: existing tab navigating to a duplicate keeps its history", async () => {
    await resetWorld();
    const target = await openViaCommit(`${baseUrl}/navTarget`, { active: false });
    const traveler = await openViaCommit(`${baseUrl}/navStart`, { active: false });
    // second real commit on the same tab: not fresh anymore, never a victim
    await swEval(
      (tabId, u) =>
        new Promise((resolve) =>
          chrome.tabs.update(tabId, { url: u }, () => {
            void chrome.runtime.lastError;
            resolve();
          }),
        ),
      traveler.id,
      `${baseUrl}/navTarget`,
    );
    await sleep(700);
    assert((await getTab(traveler.id)) !== null, "traveler alive (back-stack preserved)");
    assert((await getTab(target.id)) !== null, "target alive");
  });

  await test("dedup: a tab that outlived a restart is not fresh", async () => {
    await resetWorld();
    const target = await openViaCommit(`${baseUrl}/restartTarget`, { active: false });
    const traveler = await openViaCommit(`${baseUrl}/restartStart`, { active: true });
    // A browser restart or an extension reload wipes session state and the
    // settle pass re-seeds every tab already open. Those tabs carry a
    // back-stack the seed cannot see: seeding them fresh hands the tab the
    // user is LOOKING AT to the dedup engine on its next navigation - and a
    // page can perform that navigation by itself.
    await swEval(() => globalThis.__ttSimulateReload());
    await waitFor("re-settled", async () => (await ui({ type: "ui:getState" })).settled);
    await forceSettle();
    await swEval(
      (tabId, u) =>
        new Promise((resolve) =>
          chrome.tabs.update(tabId, { url: u }, () => {
            void chrome.runtime.lastError;
            resolve();
          }),
        ),
      traveler.id,
      `${baseUrl}/restartTarget`,
    );
    await sleep(700);
    assert((await getTab(traveler.id)) !== null, "restored tab alive - a restart is not a birth");
    assert((await getTab(target.id)) !== null, "target alive");
  });

  await test("dedup: two strikes retire the key for the session", async () => {
    await resetWorld();
    const url = `${baseUrl}/strikeMe`;
    const keeper = await openViaCommit(url, { active: false });
    const closedOnce = await openViaCommit(url, { active: false });
    await waitFor("strike1 closed", async () => (await getTab(closedOnce.id)) === null);
    const closedTwice = await openViaCommit(url, { active: false }); // reopen = strike 1
    await waitFor("strike2 closed", async () => (await getTab(closedTwice.id)) === null);
    const survivorNow = await openViaCommit(url, { active: false }); // reopen = strike 2
    await sleep(700);
    assert((await getTab(survivorNow.id)) !== null, "third reopen survives - key retired");
    const diag = await ui({ type: "ui:diagnostics" });
    const struck = Object.keys(diag.strikes).find((k) => k.startsWith("dedup:") && k.includes("strikeMe"));
    assert(struck && diag.strikes[struck].count >= 2, "strike ledger shows 2");
    assert((await getTab(keeper.id)) !== null, "keeper alive");
  });

  await test("dedup: settle gate blocks automation before settled", async () => {
    await resetWorld();
    await swEval(() => chrome.storage.session.set({ settled: false }));
    const a = await openViaCommit(`${baseUrl}/gated`, { active: false });
    const b = await openViaCommit(`${baseUrl}/gated`, { active: false });
    await sleep(700);
    assert((await getTab(a.id)) !== null && (await getTab(b.id)) !== null, "both alive: gate closed");
    await forceSettle();
  });

  await test("sweep duplicates: closes n-1 per bucket, victims archived as dupe-sweep", async () => {
    await resetWorld();
    const url = `${baseUrl}/sweepPage`;
    // build the duplicate pile with auto-dedup OFF (sweep must do the work)
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: false });
    const t1 = await openViaCommit(url, { active: false });
    const t2 = await openViaCommit(url, { active: false });
    const t3 = await openViaCommit(url, { active: false });
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: true });
    assert((await countTabsWith("/sweepPage")) === 3, "three copies built");
    const result = await ui({ type: "ui:sweepDupes", scope: "all" });
    assert(result.closed >= 2, `sweep closed ${result.closed} >= 2`);
    await waitFor("one copy left", async () => (await countTabsWith("/sweepPage")) === 1);
    const entries = await archiveEntries();
    const swept = entries.filter((e) => e.reason === "dupe-sweep" && e.url.includes("/sweepPage"));
    assert(swept.length === 2, "sweep victims landed in archive");
  });

  await test("sweep: surplus empty new-tab pages close too (not archived)", async () => {
    await resetWorld();
    const anchor = await openViaCommit(`${baseUrl}/blankAnchor`, { active: true });
    const b1 = await createTab({ url: "about:blank", active: false });
    const b2 = await createTab({ url: "about:blank", active: false });
    const b3 = await createTab({ url: "about:blank", active: false });
    await sleep(300);
    const before = await ui({ type: "ui:getState" });
    assert(before.counts.dupes >= 3, `blank surplus counted (${before.counts.dupes})`);
    const result = await ui({ type: "ui:sweepDupes", scope: "all" });
    assert(result.closed >= 3, `blanks closed (${result.closed})`);
    assert((await getTab(b1.id)) === null && (await getTab(b2.id)) === null, "blanks gone");
    assert((await getTab(anchor.id)) !== null, "content tab untouched");
    const entries = await archiveEntries();
    assert(!entries.some((e) => e.url.startsWith("about:")), "blanks never archived");
  });

  await test("archive: stale tab archived with url/title/winHint, closed, undoable state set", async () => {
    await resetWorld();
    const stale = await openViaCommit(`${baseUrl}/staleOne`, { active: false});
    const fresh = await openViaCommit(`${baseUrl}/freshOne`, { active: false});
    // freshen "fresh" by touching it at future-25h minus a minute; the stale
    // one keeps its real lastAccessed (now).
    const future = Date.now() + 25 * 3600e3;
    await swEval(
      (id) => new Promise((r) => chrome.tabs.update(id, { active: true }, () => r())),
      fresh.id,
    );
    // fresh is ACTIVE (excluded anyway); stale is idle and 25h old at `future`
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    try {
      await waitFor("stale closed", async () => (await getTab(stale.id)) === null);
    } catch (err) {
      const dump = await swEval(async () => ({
        trace: globalThis.__ttDiag.trace,
        last: globalThis.__ttDiag.last,
        session: await chrome.storage.session.get([
          "pausedUntil",
          "closeLedger",
          "closeAllowance",
          "ourGroups",
          "strikes",
        ]),
        tabs: (await chrome.tabs.query({})).map((t) => ({
          id: t.id,
          url: (t.url || "").slice(-32),
          active: t.active,
          groupId: t.groupId,
          lastAccessed: t.lastAccessed,
        })),
      }));
      throw new Error(`${err.message}\nDUMP: ${JSON.stringify(dump)}`);
    }
    assert((await getTab(fresh.id)) !== null, "fresh alive");
    const entries = await archiveEntries();
    const entry = entries.find((e) => e.url.includes("/staleOne"));
    assert(entry, "archive entry exists");
    assert(entry.title.includes("page-staleOne"), "title captured");
    assert(entry.winHint === stale.windowId, "window hint captured");
    assert(entry.reason === "auto", "reason auto");
    const { lastBatch } = await swEval(() => chrome.storage.local.get("lastBatch"));
    assert(lastBatch && lastBatch.batchId === entry.batchId, "lastBatch points at the batch");
  });

  await test("archive: exclusions hold - pinned, active, allowlisted, foreign group", async () => {
    await resetWorld();
    const future = Date.now() + 25 * 3600e3;
    const pinnedTab = await openViaCommit(`${baseUrl}/exclPinned`, { active: false});
    await swEval((id) => chrome.tabs.update(id, { pinned: true }), pinnedTab.id);
    const activeTab = await openViaCommit(`${baseUrl}/exclActive`, { active: true});
    const allowed = await openViaCommit(`${altUrl}/exclAllowed`, { active: false});
    await ui({ type: "ui:setSetting", key: "archiveAllowlist", value: ["localhost"] });
    const foreign = await openViaCommit(`${baseUrl}/exclForeign`, { active: false});
    const foreignPeer = await openViaCommit(`${baseUrl}/exclForeignPeer`, {
      active: false,
      kind: "address",
    });
    // a group made outside our engine = foreign (no registry record)
    await swEval(
      (ids) => chrome.tabs.group({ tabIds: ids }),
      [foreign.id, foreignPeer.id],
    );
    await sleep(300);
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await sleep(600);
    assert((await getTab(pinnedTab.id)) !== null, "pinned never archived");
    assert((await getTab(activeTab.id)) !== null, "active never archived");
    assert((await getTab(allowed.id)) !== null, "allowlisted never archived");
    assert((await getTab(foreign.id)) !== null, "foreign group member skipped");
    assert((await getTab(foreignPeer.id)) !== null, "foreign group member skipped 2");
    await ui({
      type: "ui:setSetting",
      key: "archiveAllowlist",
      value: ["meet.google.com", "zoom.us", "teams.microsoft.com"],
    });
  });

  await test("archive: undo restores the batch into the original window, entries removed", async () => {
    await resetWorld();
    const s1 = await openViaCommit(`${baseUrl}/undoA`, { active: false});
    const s2 = await openViaCommit(`${baseUrl}/undoB`, { active: false});
    const future = Date.now() + 25 * 3600e3;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor("both archived", async () => !(await getTab(s1.id)) && !(await getTab(s2.id)));
    const result = await ui({ type: "ui:undoLastBatch" });
    assert(result.restored >= 2, `undo restored ${result.restored} >= 2`);
    await waitFor("undoA back", async () => (await countTabsWith("/undoA")) === 1);
    await waitFor("undoB back", async () => (await countTabsWith("/undoB")) === 1);
    const entries = await archiveEntries();
    assert(
      !entries.some((e) => e.url.includes("/undoA") || e.url.includes("/undoB")),
      "restored entries removed from archive",
    );
    const back = (await queryTabs()).find((t) => t.url.includes("/undoA"));
    assert(back.windowId === s1.windowId, "restored into original window");
  });

  await test("archive: FIFO cap and TTL prune", async () => {
    const seed = [];
    for (let i = 0; i < 30; i++) {
      seed.push({
        id: `seed-${i}`,
        url: `https://seed.example/${i}`,
        title: `seed ${i}`,
        favUrl: null,
        domain: "seed.example",
        groupTitle: null,
        groupColor: null,
        winHint: 1,
        archivedAt: Date.now() - i * 1000,
        batchId: "seedbatch",
        reason: "auto",
      });
    }
    // TTL: three entries far older than 30d
    for (let i = 0; i < 3; i++) {
      seed.push({
        id: `old-${i}`,
        url: `https://old.example/${i}`,
        title: `old ${i}`,
        favUrl: null,
        domain: "old.example",
        groupTitle: null,
        groupColor: null,
        winHint: 1,
        archivedAt: Date.now() - 40 * 86400e3,
        batchId: "oldbatch",
        reason: "auto",
      });
    }
    await swEval((entries) => globalThis.__ttSeedArchive(entries), seed);
    const listed = await ui({ type: "ui:archive:list" }); // lazy TTL prune runs here
    assert(
      !listed.entries.some((e) => e.id.startsWith("old-")),
      "40d-old entries pruned at list",
    );
    assert(listed.entries.some((e) => e.id === "seed-0"), "fresh seeds kept");
    // cap: seed beyond 5000 and verify the tail is dropped
    const bulk = [];
    for (let i = 0; i < 5100; i++) {
      bulk.push({
        id: `bulk-${i}`,
        url: `https://bulk.example/${i}`,
        title: `bulk ${i}`,
        favUrl: null,
        domain: "bulk.example",
        groupTitle: null,
        groupColor: null,
        winHint: 1,
        archivedAt: Date.now(),
        batchId: "bulkbatch",
        reason: "auto",
      });
    }
    await swEval((entries) => globalThis.__ttSeedArchive(entries), bulk);
    const after = await archiveEntries();
    assert(after.length <= 5000, `cap holds: ${after.length} <= 5000`);
    await ui({ type: "ui:archive:clear", scope: "all" });
  });

  await test("archive page backend: list, restore, delete", async () => {
    await resetWorld();
    const gone = await openViaCommit(`${baseUrl}/pageRestore`, { active: false});
    const future = Date.now() + 25 * 3600e3;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor("archived", async () => (await getTab(gone.id)) === null);
    const listed = await ui({ type: "ui:archive:list" });
    const entry = listed.entries.find((e) => e.url.includes("/pageRestore"));
    assert(entry, "listed");
    const restored = await ui({ type: "ui:archive:restore", ids: [entry.id] });
    assert(restored.restored === 1, "restored one");
    await waitFor("tab back", async () => (await countTabsWith("/pageRestore")) === 1);
    const again = await ui({ type: "ui:archive:list" });
    assert(!again.entries.some((e) => e.id === entry.id), "entry removed after restore");
    // delete path
    const del = await openViaCommit(`${baseUrl}/pageDelete`, { active: false});
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor("archived 2", async () => (await getTab(del.id)) === null);
    const listed2 = await ui({ type: "ui:archive:list" });
    const entry2 = listed2.entries.find((e) => e.url.includes("/pageDelete"));
    const deleted = await ui({ type: "ui:archive:delete", ids: [entry2.id] });
    assert(deleted.deleted === 1, "deleted one");
  });

  // --- stale action: archive / discard / discard-then-archive --------------------
  // One clock and one exclusion fence serve all three modes; only the verb
  // differs. Spec: docs/specs/stale-action-discard.md.

  const setStaleAction = (value) => ui({ type: "ui:setSetting", key: "staleAction", value });
  const countersNow = () => swEval(() => chrome.storage.local.get("counters"));

  await test("stale: discard mode unloads at the threshold and closes nothing", async () => {
    await resetWorld();
    await setStaleAction("discard");
    const tab = await openViaCommit(`${baseUrl}/discardMe`, { active: false });
    const future = Date.now() + 25 * 3600e3;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor("tab unloaded", async () => (await getTab(tab.id))?.discarded === true);
    assert((await getTab(tab.id)) !== null, "the tab is still on the strip");
    const entries = await archiveEntries();
    assert(!entries.some((e) => e.url.includes("/discardMe")), "nothing written to the archive");
    const { counters } = await countersNow();
    assert(counters.discardedToday >= 1, `the day's unload count moved (${counters?.discardedToday})`);
    await setStaleAction("archive");
  });

  await test("stale: discard mode waits for the full threshold, not half", async () => {
    await resetWorld();
    await setStaleAction("discard");
    const tab = await openViaCommit(`${baseUrl}/halfWay`, { active: false });
    // 13h into a 24h threshold: past half, short of the line.
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 13 * 3600e3);
    await sleep(600);
    assert((await getTab(tab.id))?.discarded === false, "half-threshold does not exist in this mode");
    await setStaleAction("archive");
  });

  await test("stale: archive mode closes and leaves nothing discarded", async () => {
    await resetWorld();
    // Set explicitly rather than trusting the default: a failing test above
    // dies before its own restore line, and a leaked mode would make this one
    // fail for a reason that is not its own.
    await setStaleAction("archive");
    const tab = await openViaCommit(`${baseUrl}/archiveVerb`, { active: false });
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 25 * 3600e3);
    await waitFor("archived", async () => (await getTab(tab.id)) === null);
    const { counters } = await countersNow();
    assert(!counters.discardedToday, "the archive mode never unloads");
  });

  await test("stale: discard-then-archive unloads at half and archives at the threshold", async () => {
    await resetWorld();
    await setStaleAction("discard-then-archive");
    const tab = await openViaCommit(`${baseUrl}/twoTiers`, { active: false });
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 13 * 3600e3);
    await waitFor("unloaded at half", async () => (await getTab(tab.id))?.discarded === true);
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 25 * 3600e3);
    await waitFor("archived at the threshold", async () => (await getTab(tab.id)) === null);
    const entries = await archiveEntries();
    assert(entries.some((e) => e.url.includes("/twoTiers")), "the archive row exists");
    await setStaleAction("archive");
  });

  await test("stale: an unloaded tab is not unloaded again", async () => {
    await resetWorld();
    await setStaleAction("discard");
    const tab = await openViaCommit(`${baseUrl}/onlyOnce`, { active: false });
    const future = Date.now() + 25 * 3600e3;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor("unloaded", async () => (await getTab(tab.id))?.discarded === true);
    const first = (await countersNow()).counters.discardedToday;
    await swEval((n) => globalThis.__ttTick({ now: n }), future + 3600e3);
    await sleep(600);
    const second = (await countersNow()).counters.discardedToday;
    assert(second === first, `no repeat unload (${first} -> ${second})`);
    await setStaleAction("archive");
  });

  await test("stale: discard mode respects the archive exclusions", async () => {
    await resetWorld();
    await setStaleAction("discard");
    const pinnedTab = await openViaCommit(`${baseUrl}/discPinned`, { active: false });
    await swEval((id) => chrome.tabs.update(id, { pinned: true }), pinnedTab.id);
    const activeTab = await openViaCommit(`${baseUrl}/discActive`, { active: true });
    const allowed = await openViaCommit(`${altUrl}/discAllowed`, { active: false });
    await ui({ type: "ui:setSetting", key: "archiveAllowlist", value: ["localhost"] });
    await sleep(300);
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 25 * 3600e3);
    await sleep(800);
    assert((await getTab(pinnedTab.id))?.discarded === false, "pinned never unloaded");
    assert((await getTab(activeTab.id))?.discarded === false, "active never unloaded");
    assert((await getTab(allowed.id))?.discarded === false, "allowlisted never unloaded");
    await ui({
      type: "ui:setSetting",
      key: "archiveAllowlist",
      value: ["meet.google.com", "zoom.us", "teams.microsoft.com"],
    });
    await setStaleAction("archive");
  });

  await test("settings: discardStale migrates to staleAction", async () => {
    // Through the engine's own read path, not the schema in isolation: a
    // profile that still stores the retired flag must reach the same answer
    // the popup and the options page paint from.
    const seen = await swEval(async () => {
      const before = (await chrome.storage.sync.get("settings")).settings || {};
      const raw = { ...before };
      delete raw.staleAction;
      raw.discardStale = true;
      await chrome.storage.sync.set({ settings: raw });
      const migrated = (await globalThis.__ttUiCall({ type: "ui:getState" })).settings.staleAction;
      await chrome.storage.sync.set({ settings: { ...before, staleAction: "archive" } });
      const restored = (await globalThis.__ttUiCall({ type: "ui:getState" })).settings.staleAction;
      return { migrated, restored, schema: ttSchema.normalizeSettings({ discardStale: false }).staleAction };
    });
    assert(
      seen.migrated === "discard-then-archive",
      `the retired toggle keeps its behaviour (got "${seen.migrated}")`,
    );
    assert(seen.schema === "archive", "an off toggle means plain archiving");
    assert(seen.restored === "archive", "and an explicit value outranks the retired key");
  });

  await test("stale: discarding keeps the tab id and its group", async () => {
    await resetWorld();
    const one = await openViaCommit(`${altUrl}/keepIdA`, { active: false });
    const two = await openViaCommit(`${altUrl}/keepIdB`, { active: false });
    await waitFor("group minted", async () => (await getTab(two.id)).groupId !== -1);
    const groupBefore = (await getTab(two.id)).groupId;
    await swEval((id) => new Promise((r) => chrome.tabs.discard(id, () => r())), two.id);
    await sleep(500);
    const after = await getTab(two.id);
    assert(after !== null, "the tab id still resolves after a discard");
    assert(after.discarded === true, "and it reports itself unloaded");
    assert(after.groupId === groupBefore, "and it stayed in its group");
    assert(after.url.includes("/keepIdB"), "and it kept its url");
    assert((await getTab(one.id)) !== null, "its peer is untouched");
  });

  await test("options: the sync note follows the stale action", async () => {
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    await page.goto(`${extBase}options.html`, { waitUntil: "networkidle0" });
    await sleep(600);
    const read = () => page.evaluate(() => document.getElementById("staleActionNote").hidden);
    const pick = async (value) => {
      await page.select("#staleAction", value);
      await sleep(300);
      return read();
    };
    assert((await read()) === true, "no note under the archive default");
    assert((await pick("discard")) === false, "the note appears for the unload mode");
    assert(
      (await pick("discard-then-archive")) === false,
      "and for the mode that unloads first",
    );
    assert((await pick("archive")) === true, "and goes away again");
    const text = await page.evaluate(
      () => document.getElementById("staleActionNote").textContent,
    );
    assert(/device/i.test(text), `the note names the device boundary (got "${text.slice(0, 40)}")`);
    await page.close();
    await setStaleAction("archive");
  });

  await test("archive: the empty state names the unload mode", async () => {
    await ui({ type: "ui:archive:clear", scope: "all" });
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    const emptyText = async () => {
      await page.goto(`${extBase}archive.html`, { waitUntil: "networkidle0" });
      await sleep(500);
      return page.evaluate(() => {
        const el = document.getElementById("empty");
        return { hidden: el.hidden, text: el.textContent };
      });
    };
    const plain = await emptyText();
    assert(!plain.hidden, "the empty state shows when there is nothing archived");
    await setStaleAction("discard");
    const explained = await emptyText();
    assert(
      explained.text !== plain.text && /unload|memory/i.test(explained.text),
      `the unload mode explains its own empty archive (got "${explained.text.slice(0, 48)}")`,
    );
    await page.close();
    await setStaleAction("archive");
  });

  await test("popup: every archive word follows the stale action", async () => {
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    const read = async () => {
      await page.goto(`${extBase}popup.html`, { waitUntil: "networkidle0" });
      await sleep(700);
      return page.evaluate(() => ({
        note: document.getElementById("staleMode").textContent,
        toggle: document.getElementById("archiveToggleLabel").textContent,
        stale: document.getElementById("staleCountLabel").textContent,
        counted: document.getElementById("archivedCountLabel").textContent,
        button: document.getElementById("archiveNowBtn").textContent,
      }));
    };
    const archiving = await read();
    assert(archiving.note === "", "the archive mode says nothing extra");
    assert(/archive/i.test(archiving.toggle), `the switch names archiving (got "${archiving.toggle}")`);
    await setStaleAction("discard");
    const unloading = await read();
    assert(unloading.note.length > 0, "the unload mode names itself");
    assert(/device/i.test(unloading.note), "and says the unload stops at this device");
    assert(
      /unload/i.test(unloading.toggle) && !/archive/i.test(unloading.toggle),
      `the switch stops promising an archive (got "${unloading.toggle}")`,
    );
    assert(/unload/i.test(unloading.stale), `the stale tile follows too (got "${unloading.stale}")`);
    assert(
      /unloaded/i.test(unloading.counted),
      `the day's counter counts unloads (got "${unloading.counted}")`,
    );
    assert(
      /close/i.test(unloading.button),
      `the explicit command warns that it closes (got "${unloading.button}")`,
    );
    // "Unload first, archive later" DOES archive - its wording stays.
    await setStaleAction("discard-then-archive");
    const both = await read();
    assert(/archive/i.test(both.toggle), "the two-tier mode keeps the archive wording");
    assert(both.note.length > 0, "and still carries the device note");
    await page.close();
    await setStaleAction("archive");
  });

  await test("options: a dead clock dims the stale action instead of pretending", async () => {
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    await page.goto(`${extBase}options.html`, { waitUntil: "networkidle0" });
    await sleep(600);
    const read = () =>
      page.evaluate(() => ({
        dim: document.getElementById("staleActionRow").classList.contains("dim"),
        disabled: document.getElementById("staleAction").disabled,
        note: document.getElementById("staleActionNote").hidden
          ? ""
          : document.getElementById("staleActionNote").textContent,
        notifyDim: document.getElementById("archiveNotifyRow").classList.contains("dim"),
        notifyDisabled: document.getElementById("archiveNotify").disabled,
      }));
    const live = await read();
    assert(!live.dim && !live.disabled, "a live clock leaves the control alone");
    await page.select("#staleAction", "discard");
    await sleep(300);
    const silent = await read();
    assert(
      silent.notifyDim && silent.notifyDisabled,
      "the batch notification cannot govern a mode that never closes",
    );
    await page.select("#archiveAfter", "off");
    await sleep(300);
    const dead = await read();
    assert(dead.dim && dead.disabled, "no clock, no live-looking control");
    assert(dead.note.length > 0 && !/device/i.test(dead.note), "and it says why, not the sync note");
    await page.select("#archiveAfter", "24h");
    await sleep(300);
    assert(!(await read()).dim, "and it comes back with the clock");
    await page.close();
    await setStaleAction("archive");
  });

  await test("stale: the explicit archive command outranks the unload mode", async () => {
    await resetWorld();
    await setStaleAction("discard");
    const tab = await openViaCommit(`${baseUrl}/manualOverride`, { active: false });
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 25 * 3600e3);
    await waitFor("unloaded first", async () => (await getTab(tab.id))?.discarded === true);
    // A click is the user, a mode governs automation (two-explicit-commands
    // rule). This command reads the clock outside a tick, so the harness moves
    // the clock around the call itself.
    await swEval((n) => globalThis.__ttSetClock(n), Date.now() + 25 * 3600e3);
    const result = await ui({ type: "ui:archiveStaleNow" });
    await swEval(() => globalThis.__ttSetClock(null));
    assert(result.archived >= 1, `the command archived (${result.archived})`);
    await waitFor("closed by the command", async () => (await getTab(tab.id)) === null);
    const entries = await archiveEntries();
    assert(entries.some((e) => e.url.includes("/manualOverride")), "and wrote the archive row");
    await setStaleAction("archive");
  });

  await test("archive: a freed tab keeps its group name in the archive row", async () => {
    await resetWorld();
    await ui({ type: "ui:archive:clear", scope: "all" });
    const keeper = await openViaCommit(`${altUrl}/freedKeeper`, { active: false });
    const peer = await openViaCommit(`${altUrl}/freedPeer`, { active: false });
    await waitFor("group minted", async () => (await getTab(peer.id)).groupId !== -1);
    const title = (await swEval((gid) => chrome.tabGroups.get(gid), (await getTab(peer.id)).groupId))
      .title;
    // A close by hand shrinks the group to one; the enforcer frees the
    // survivor on the tick, never under the user's fingers (spec
    // lone-group-dissolve).
    await swEval((id) => new Promise((r) => chrome.tabs.remove(id, () => r())), peer.id);
    await sleep(400);
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
    await waitFor("survivor freed", async () => (await getTab(keeper.id))?.groupId === -1);
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 25 * 3600e3);
    await waitFor("survivor archived", async () => (await getTab(keeper.id)) === null);
    const entry = (await archiveEntries()).find((e) => e.url.includes("/freedKeeper"));
    assert(entry, "the archive row exists");
    assert(
      entry.groupTitle === title,
      `the row remembers the group it lived in (got "${entry.groupTitle}", want "${title}")`,
    );
  });

  await test("groups: second same-site tab mints the group; singleton stays loose", async () => {
    await resetWorld();
    const solo = await openViaCommit(`${altUrl}/gSolo`, { active: false });
    await sleep(500);
    assert((await getTab(solo.id)).groupId === -1, "singleton ungrouped");
    const peer = await openViaCommit(`${altUrl}/gPeer`, { active: false });
    await waitFor("group minted", async () => (await getTab(peer.id)).groupId !== -1);
    const soloNow = await getTab(solo.id);
    const peerNow = await getTab(peer.id);
    assert(soloNow.groupId === peerNow.groupId, "both in one group");
    const group = await swEval((gid) => chrome.tabGroups.get(gid), peerNow.groupId);
    assert(group.title === "Localhost", `clean title (got "${group.title}")`);
    const diag = await ui({ type: "ui:diagnostics" });
    assert(diag.ourGroups[String(peerNow.groupId)], "registered as ours");
  });

  await test("groups: third tab joins; other site gets its own group; pinned never grouped", async () => {
    const third = await openViaCommit(`${altUrl}/gThird`, { active: false });
    await waitFor("third joined", async () => (await getTab(third.id)).groupId !== -1);
    const other = await openViaCommit(`${baseUrl}/gOtherA`, { active: false });
    const otherPeer = await openViaCommit(`${baseUrl}/gOtherB`, { active: false });
    await waitFor("second group", async () => (await getTab(otherPeer.id)).groupId !== -1);
    assert(
      (await getTab(other.id)).groupId === (await getTab(otherPeer.id)).groupId,
      "same second group",
    );
    assert(
      (await getTab(third.id)).groupId !== (await getTab(otherPeer.id)).groupId,
      "different groups per site",
    );
    const pinnedTab = await openViaCommit(`${altUrl}/gPinned`, { active: false });
    await swEval((id) => chrome.tabs.update(id, { pinned: true }), pinnedTab.id);
    await swEval(
      (tabId, u) =>
        globalThis.__ttSimulateCommit({
          tabId,
          url: u,
          transitionType: "link",
          transitionQualifiers: [],
        }),
      pinnedTab.id,
      `${altUrl}/gPinned`,
    );
    await sleep(500);
    assert((await getTab(pinnedTab.id)).groupId === -1, "pinned never grouped");
  });

  await test("groups: foreign group untouched by organize now and continuous mode", async () => {
    await resetWorld();
    const f1 = await createTab({ url: `${baseUrl}/foreignKeep1` });
    const f2 = await createTab({ url: `${baseUrl}/foreignKeep2` });
    await sleep(300);
    const foreignGid = await swEval((ids) => chrome.tabs.group({ tabIds: ids }), [f1.id, f2.id]);
    await swEval((gid) => chrome.tabGroups.update(gid, { title: "MINE", color: "red" }), foreignGid);
    await sleep(300);
    await ui({ type: "ui:organizeNow", scope: "all" });
    await sleep(500);
    const g = await swEval((gid) => chrome.tabGroups.get(gid), foreignGid);
    assert(g.title === "MINE" && g.color === "red", "foreign group untouched");
    assert((await getTab(f1.id)).groupId === foreignGid, "members stay");
    const diag = await ui({ type: "ui:diagnostics" });
    assert(!diag.ourGroups[String(foreignGid)], "never adopted");
  });

  await test("groups: user pull-out respected; rename of our group disowns it", async () => {
    await resetWorld();
    const a = await openViaCommit(`${altUrl}/pull1`, { active: false });
    const b = await openViaCommit(`${altUrl}/pull2`, { active: false });
    await waitFor("grouped", async () => (await getTab(b.id)).groupId !== -1);
    const gid = (await getTab(b.id)).groupId;
    // user pulls b out
    await swEval((id) => chrome.tabs.ungroup(id), b.id);
    await waitFor("ungrouped", async () => (await getTab(b.id)).groupId === -1);
    await sleep(400);
    // next commit on b must NOT regroup it
    await swEval(
      (tabId, u) =>
        globalThis.__ttSimulateCommit({
          tabId,
          url: u,
          transitionType: "link",
          transitionQualifiers: [],
        }),
      b.id,
      `${altUrl}/pull2`,
    );
    await sleep(500);
    assert((await getTab(b.id)).groupId === -1, "pulled-out tab left alone");
    // user renames our group -> disowned
    await swEval((g) => chrome.tabGroups.update(g, { title: "Custom" }), gid);
    await sleep(400);
    const diag = await ui({ type: "ui:diagnostics" });
    assert(!diag.ourGroups[String(gid)], "renamed group disowned");
  });

  // The size floor after creation: a group of ours that falls to a single tab
  // is leftover furniture, so it is dissolved and its tab re-filed. Our own
  // closes act at once, the user's own closes wait for the tick.

  await test("groups: duplicate sweep down to one dissolves the group, survivor freed", async () => {
    await resetWorld();
    // Two copies of one page: same URL for the sweep, same domain for the group.
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: false });
    const keeper = await openViaCommit(`${altUrl}/loneSweep`, { active: false });
    const doomed = await openViaCommit(`${altUrl}/loneSweep`, { active: false });
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: true });
    await waitFor("group minted", async () => (await getTab(doomed.id)).groupId !== -1);
    const gid = (await getTab(doomed.id)).groupId;
    assert((await getTab(keeper.id)).groupId === gid, "both members of one group");
    await ui({ type: "ui:sweepDupes", scope: "all" });
    await waitFor("one copy left", async () => (await countTabsWith("/loneSweep")) === 1);
    await waitFor("survivor freed", async () => {
      const s = (await queryTabs()).find((t) => t.url.includes("/loneSweep"));
      return s && s.groupId === -1 ? s : null;
    });
    const diag = await ui({ type: "ui:diagnostics" });
    assert(!diag.ourGroups[String(gid)], "group dropped from the registry");
  });

  await test("groups: archive down to one dissolves the group", async () => {
    await resetWorld();
    const keep = await openViaCommit(`${altUrl}/loneKeep`, { active: false });
    const doomed = await openViaCommit(`${altUrl}/loneDoomed`, { active: false });
    await waitFor("group minted", async () => (await getTab(doomed.id)).groupId !== -1);
    const gid = (await getTab(doomed.id)).groupId;
    // keep is ACTIVE, so the archive never takes it; doomed is stale at +25h
    await swEval(
      (id) => new Promise((r) => chrome.tabs.update(id, { active: true }, () => r())),
      keep.id,
    );
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 25 * 3600e3);
    await waitFor("stale member archived", async () => (await getTab(doomed.id)) === null);
    await waitFor("group dissolved", async () => (await getTab(keep.id)).groupId === -1);
    const diag = await ui({ type: "ui:diagnostics" });
    assert(!diag.ourGroups[String(gid)], "group dropped from the registry");
  });

  await test("groups: a rule group survives a single member", async () => {
    await resetWorld();
    await ui({ type: "ui:customGroups:set", list: [{ name: "Ruled", domains: ["127.0.0.1"] }] });
    const only = await openViaCommit(`${baseUrl}/ruledOne`, { active: false });
    await waitFor("rule group formed", async () => (await getTab(only.id)).groupId !== -1);
    const gid = (await getTab(only.id)).groupId;
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
    await sleep(400);
    assert((await getTab(only.id)).groupId === gid, "a standing order outranks the size floor");
    const diag = await ui({ type: "ui:diagnostics" });
    assert(diag.ourGroups[String(gid)], "still registered as ours");
    await ui({ type: "ui:customGroups:set", list: [] });
  });

  await test("groups: a protected title survives a single member", async () => {
    await resetWorld();
    const a = await openViaCommit(`${altUrl}/protA`, { active: false });
    const b = await openViaCommit(`${altUrl}/protB`, { active: false });
    await waitFor("group minted", async () => (await getTab(b.id)).groupId !== -1);
    const gid = (await getTab(b.id)).groupId;
    const group = await swEval((g) => chrome.tabGroups.get(g), gid);
    await ui({ type: "ui:setSetting", key: "protectedGroups", value: [group.title] });
    await swEval((id) => chrome.tabs.remove(id), a.id);
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
    await sleep(400);
    assert((await getTab(b.id)).groupId === gid, "the user's lock outranks the size floor");
    await ui({ type: "ui:setSetting", key: "protectedGroups", value: [] });
  });

  await test("groups: the Other catch-all survives a single member", async () => {
    await resetWorld();
    const one = await openViaCommit(`${baseUrl}/otherOne`, { active: false });
    const two = await openViaCommit(`${altUrl}/otherTwo`, { active: false });
    await ui({ type: "ui:organizeNow", scope: "all" });
    await waitFor("parked in Other", async () => (await getTab(one.id)).groupId !== -1);
    const gid = (await getTab(one.id)).groupId;
    assert((await getTab(two.id)).groupId === gid, "both parked together");
    await swEval((id) => chrome.tabs.remove(id), two.id);
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
    await sleep(400);
    // Dissolving the parking lot would strand its member loose - the exact
    // thing "with parking on, nothing stays loose" promises never happens.
    assert((await getTab(one.id)).groupId === gid, "the catch-all survives at one");
  });

  await test("groups: hand-closed down to one waits for the tick, then dissolves", async () => {
    await resetWorld();
    const a = await openViaCommit(`${altUrl}/handA`, { active: false });
    const b = await openViaCommit(`${altUrl}/handB`, { active: false });
    await waitFor("group minted", async () => (await getTab(b.id)).groupId !== -1);
    const gid = (await getTab(b.id)).groupId;
    await swEval((id) => chrome.tabs.remove(id), a.id); // the user's own hand
    await sleep(700);
    assert((await getTab(b.id)).groupId === gid, "the strip does not jump mid-series");
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
    await waitFor("dissolved on the tick", async () => (await getTab(b.id)).groupId === -1);
  });

  await test("groups: lone dissolve is a self-op - no strike, freed tab regroups", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: false });
    await openViaCommit(`${altUrl}/selfopOne`, { active: false });
    const dup = await openViaCommit(`${altUrl}/selfopOne`, { active: false });
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: true });
    await waitFor("group minted", async () => (await getTab(dup.id)).groupId !== -1);
    await ui({ type: "ui:sweepDupes", scope: "all" });
    await waitFor("survivor freed", async () => {
      const s = (await queryTabs()).find((t) => t.url.includes("/selfopOne"));
      return s && s.groupId === -1 ? s : null;
    });
    const diag = await ui({ type: "ui:diagnostics" });
    const groupStrike = Object.keys(diag.strikes).find((k) => k.startsWith("group:"));
    assert(!groupStrike, `dissolve recorded no strike (got ${groupStrike})`);
    // An unmarked leave would also have set the hands-off flag: prove it did
    // not by letting the freed tab regroup with its next peer.
    const peer = await openViaCommit(`${altUrl}/selfopPeer`, { active: false });
    await waitFor("freed tab regroups with its peer", async () => {
      const s = (await queryTabs()).find((t) => t.url.includes("/selfopOne"));
      const p = await getTab(peer.id);
      return s && p && p.groupId !== -1 && s.groupId === p.groupId;
    });
  });

  await test("groups: a foreign group of one survives the enforcer", async () => {
    await resetWorld();
    const f1 = await createTab({ url: `${baseUrl}/foreignLone1` });
    const f2 = await createTab({ url: `${baseUrl}/foreignLone2` });
    await sleep(300);
    const foreignGid = await swEval((ids) => chrome.tabs.group({ tabIds: ids }), [f1.id, f2.id]);
    await swEval(
      (gid) => chrome.tabGroups.update(gid, { title: "THEIRS", color: "red" }),
      foreignGid,
    );
    await sleep(300);
    await swEval((id) => chrome.tabs.remove(id), f2.id);
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
    await sleep(400);
    assert((await getTab(f1.id)).groupId === foreignGid, "foreign group of one untouched");
    const g = await swEval((gid) => chrome.tabGroups.get(gid), foreignGid);
    assert(g.title === "THEIRS", "foreign group keeps its name");
  });

  await test("groups: a freed lone tab parks in the existing Other", async () => {
    await resetWorld();
    const parked = await openViaCommit(`${baseUrl}/parkAnchor`, { active: false });
    const alt1 = await openViaCommit(`${altUrl}/parkAlt1`, { active: false });
    await ui({ type: "ui:organizeNow", scope: "all" });
    await waitFor("Other minted", async () => (await getTab(parked.id)).groupId !== -1);
    const otherGid = (await getTab(parked.id)).groupId;
    const alt2 = await openViaCommit(`${altUrl}/parkAlt2`, { active: false });
    await waitFor("alt pair takes its own group", async () => {
      const a = await getTab(alt1.id);
      const b = await getTab(alt2.id);
      return a && b && a.groupId !== -1 && a.groupId === b.groupId && a.groupId !== otherGid;
    });
    await swEval((id) => chrome.tabs.remove(id), alt2.id);
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
    await waitFor(
      "freed tab parked in Other",
      async () => (await getTab(alt1.id)).groupId === otherGid,
    );
  });

  await test("groups: a lone tab settles loose - no mint/dissolve churn", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "otherGroup", value: false });
    const solo = await openViaCommit(`${altUrl}/churnSolo`, { active: false });
    for (let i = 0; i < 3; i++) {
      await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
      await sleep(250);
    }
    assert((await getTab(solo.id)).groupId === -1, "singleton stays loose across ticks");
    const diag = await ui({ type: "ui:diagnostics" });
    assert(Object.keys(diag.ourGroups).length === 0, "nothing minted just to be dissolved");
    await ui({ type: "ui:setSetting", key: "otherGroup", value: true });
  });

  await test("collapse: idle our-group collapses on tick; user expand strikes; twice retires", async () => {
    await resetWorld();
    const a = await openViaCommit(`${baseUrl}/colA`, { active: false });
    const b = await openViaCommit(`${baseUrl}/colB`, { active: false });
    await waitFor("grouped", async () => (await getTab(b.id)).groupId !== -1);
    const gid = (await getTab(b.id)).groupId;
    // keep another tab active so members are not active
    await openViaCommit(`${altUrl}/colFocus`, { active: true});
    const future = Date.now() + 11 * 60e3; // > 10m collapse threshold, < archive
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor("collapsed", async () => (await swEval((g) => chrome.tabGroups.get(g), gid)).collapsed);
    // user expands: strike 1, touch
    await swEval((g) => chrome.tabGroups.update(g, { collapsed: false }), gid);
    await sleep(400);
    const future2 = future + 12 * 60e3;
    await swEval((n) => globalThis.__ttTick({ now: n }), future2);
    await waitFor(
      "collapsed again",
      async () => (await swEval((g) => chrome.tabGroups.get(g), gid)).collapsed,
    );
    await swEval((g) => chrome.tabGroups.update(g, { collapsed: false }), gid);
    await sleep(400);
    const future3 = future2 + 12 * 60e3;
    await swEval((n) => globalThis.__ttTick({ now: n }), future3);
    await sleep(700);
    const group = await swEval((g) => chrome.tabGroups.get(g), gid);
    assert(group.collapsed === false, "second expand retired collapsing (two strikes)");
  });

  await test("merge windows: loose tabs and whole groups move; pinned stay behind", async () => {
    await resetWorld();
    const current = (await queryTabs({ active: true }))[0].windowId;
    const newWin = await swEval(
      () =>
        new Promise((resolve) =>
          chrome.windows.create({ url: "about:blank" }, (w) => resolve({ id: w.id })),
        ),
    );
    await sleep(300);
    const loose = await createTab({ url: `${baseUrl}/mergeLoose`, windowId: newWin.id });
    const g1 = await createTab({ url: `${baseUrl}/mergeG1`, windowId: newWin.id });
    const g2 = await createTab({ url: `${baseUrl}/mergeG2`, windowId: newWin.id });
    const gid = await swEval((ids) => chrome.tabs.group({ tabIds: ids }), [g1.id, g2.id]);
    await swEval((g) => chrome.tabGroups.update(g, { title: "KeepMe", color: "purple" }), gid);
    const pinnedStay = await createTab({ url: `${baseUrl}/mergePinned`, windowId: newWin.id });
    await swEval((id) => chrome.tabs.update(id, { pinned: true }), pinnedStay.id);
    await sleep(400);
    const result = await ui({ type: "ui:mergeWindows", targetWindowId: current });
    assert(result.moved >= 3, `moved ${result.moved} >= 3`);
    assert(result.groupsMoved === 1, "one group moved");
    await waitFor("loose moved", async () => (await getTab(loose.id)).windowId === current);
    const movedG1 = await getTab(g1.id);
    assert(movedG1.windowId === current, "grouped tab moved");
    const group = await swEval((g) => chrome.tabGroups.get(g), movedG1.groupId);
    assert(group.title === "KeepMe" && group.color === "purple", "group identity preserved");
    const pinnedNow = await getTab(pinnedStay.id);
    assert(pinnedNow.windowId === newWin.id, "pinned stayed in its window");
    assert(result.pinnedLeft >= 1, "reported pinned left behind");
    // cleanup: unpin and close the leftover window
    await swEval((id) => chrome.tabs.update(id, { pinned: false }), pinnedStay.id);
    await swEval((id) => new Promise((r) => chrome.windows.remove(id, () => r())), newWin.id);
  });

  await test("circuit breaker: close storm capped, automation pauses, single notification", async () => {
    await resetWorld();
    // stuff the ledger to the brim, then ask for two more closes
    await swEval((burst) => {
      const ledger = [];
      for (let i = 0; i < burst; i++) ledger.push(Date.now());
      return chrome.storage.session.set({ closeLedger: ledger, closeAllowance: 0 });
    }, 25);
    const v1 = await openViaCommit(`${baseUrl}/breakerA`, { active: false });
    const v2 = await openViaCommit(`${baseUrl}/breakerA`, { active: false });
    await sleep(700);
    assert((await getTab(v2.id)) !== null, "close refused by breaker");
    const state = await ui({ type: "ui:getState" });
    assert(state.paused === true, "automation paused");
    // unpause + clear ledger for the rest of the suite
    await swEval(() =>
      chrome.storage.session.set({ pausedUntil: 0, closeLedger: [], breakerNotifiedAt: 0 }),
    );
  });

  await test("smart: mock AI organizes by topic; garbage falls back to domains", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const t1 = await createTab({ url: `${baseUrl}/topicCats` });
    const t2 = await createTab({ url: `${altUrl}/topicCatCare` });
    await sleep(400);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: () => JSON.stringify({ groups: [{ name: "Cats", tabIndices: [0, 1] }] }),
      }),
    );
    const result = await ui({ type: "ui:smartOrganize", scope: "all" });
    assert(result.groupsCreated >= 1, "smart group created");
    const t1Now = await getTab(t1.id);
    const t2Now = await getTab(t2.id);
    assert(t1Now.groupId !== -1 && t1Now.groupId === t2Now.groupId, "both in the topic group");
    const group = await swEval((g) => chrome.tabGroups.get(g), t1Now.groupId);
    assert(group.title === "Cats", "topic title applied");
    // garbage response -> domain fallback, never garbage groups
    const g1 = await createTab({ url: `${baseUrl}/fallbackA` });
    const g2 = await createTab({ url: `${baseUrl}/fallbackB` });
    await sleep(400);
    await swEval(() =>
      globalThis.__ttSetMockAi({ availability: "available", respond: () => "not json at all" }),
    );
    const fb = await ui({ type: "ui:smartOrganize", scope: "all" });
    assert(fb.fellBack === true, "fell back");
    const g1Now = await getTab(g1.id);
    assert(g1Now.groupId !== -1, "domain fallback grouped");
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("no model: the review places by site, the catch-all never eats the window", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    await ui({ type: "ui:setSetting", key: "otherGroup", value: true });
    const a1 = await createTab({ url: `${baseUrl}/noModelA1` });
    const a2 = await createTab({ url: `${baseUrl}/noModelA2` });
    const b1 = await createTab({ url: `${altUrl}/noModelB1` });
    await createTab({ url: `${altUrl}/noModelB2` });
    await sleep(400);
    // The user flips AI on while Chrome has never downloaded the model. The
    // mode change wakes the background review - and topic mode tells it to
    // make no site buckets, because the AI owns clustering. With no AI behind
    // that, nothing places anything and the catch-all takes the whole window.
    await swEval(() => globalThis.__ttSetMockAi({ availability: "downloadable" }));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "topic" });
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now());
    await sleep(800);
    const a1Now = await getTab(a1.id);
    const a2Now = await getTab(a2.id);
    const b1Now = await getTab(b1.id);
    assert(a1Now.groupId !== -1 && a1Now.groupId === a2Now.groupId, "one site, one group");
    assert(b1Now.groupId !== a1Now.groupId, "the second site got its own group");
    const diag = await ui({ type: "ui:diagnostics" });
    const parked = Object.entries(diag.ourGroups).filter(([, g]) => g.other);
    assert(
      !parked.some(([gid]) => Number(gid) === a1Now.groupId || Number(gid) === b1Now.groupId),
      "nobody was parked in the catch-all",
    );
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("no model: Smart Organize answers instead of sitting on a download", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const c1 = await createTab({ url: `${baseUrl}/noModelC1` });
    const c2 = await createTab({ url: `${baseUrl}/noModelC2` });
    await sleep(400);
    // A model that never answers is what LanguageModel.create() looks like
    // while Chrome pulls 2-4 GB: the click must not disappear into it.
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "downloadable",
        respond: () => new Promise(() => {}),
      }),
    );
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    const state = await ui({ type: "ui:getState" });
    assert(state.smartUsable === false, "the engine says the tier cannot run");
    const answered = await Promise.race([
      ui({ type: "ui:smartOrganize", scope: "all" }),
      sleep(6000).then(() => null),
    ]);
    assert(answered, "the click was answered, not swallowed by the download");
    assert(answered.fellBack === true, "answered by the deterministic pass");
    const c1Now = await getTab(c1.id);
    assert(
      c1Now.groupId !== -1 && c1Now.groupId === (await getTab(c2.id)).groupId,
      "grouped by site meanwhile",
    );
    assert(!(await ui({ type: "ui:getState" })).smartProgress, "no meter left frozen");
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("restart: reload re-adopts domain groups by 3-of-3 signature", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    const a = await openViaCommit(`${altUrl}/readopt1`, { active: false });
    const b = await openViaCommit(`${altUrl}/readopt2`, { active: false });
    await waitFor("grouped", async () => (await getTab(b.id)).groupId !== -1);
    const gid = (await getTab(b.id)).groupId;
    await swEval(() => globalThis.__ttSimulateReload());
    await waitFor("re-settled", async () => (await ui({ type: "ui:getState" })).settled);
    await forceSettle();
    const diag = await ui({ type: "ui:diagnostics" });
    assert(diag.ourGroups[String(gid)], "group re-adopted after reload");
    assert(diag.ourGroups[String(gid)].domain === "localhost", "domain restored");
  });

  await test("popup backend: counts match constructed reality; toggles write settings", async () => {
    await forceSettle();
    const state = await ui({ type: "ui:getState" });
    const tabs = await queryTabs();
    assert(state.counts.tabs === tabs.length, `tab count ${state.counts.tabs} == ${tabs.length}`);
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: false });
    assert((await ui({ type: "ui:getState" })).settings.dedupAuto === false, "toggle persisted");
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: true });
    const bad = await ui({ type: "ui:setSetting", key: "nonsense", value: 1 });
    assert(bad.ok === false, "unknown key rejected");
  });

  await test("popup count: pinned twins are not a duplicate any button could sweep", async () => {
    await resetWorld();
    const before = (await ui({ type: "ui:getState" })).counts.dupes;
    // Two PINNED copies of one page - exactly what TruePin's mirror puts in
    // every window, by design, and the two ship as a family. Neither can ever
    // be a victim (pinned is never closed), so counting them as surplus hung a
    // permanent red badge on a strip no button would ever tidy.
    // Pin FIRST, then navigate: a tab pinned before its commit is no victim.
    const ids = [];
    for (let i = 0; i < 2; i++) {
      const tab = await createTab({ url: "about:blank", active: false });
      await swEval(
        (id) => new Promise((r) => chrome.tabs.update(id, { pinned: true }, () => r())),
        tab.id,
      );
      await swEval(
        (tabId, u) =>
          new Promise((resolve) =>
            chrome.tabs.update(tabId, { url: u }, () => {
              void chrome.runtime.lastError;
              resolve();
            }),
          ),
        tab.id,
        `${baseUrl}/pinnedTwin`,
      );
      ids.push(tab.id);
    }
    await sleep(800);
    assert(
      (await getTab(ids[0])) !== null && (await getTab(ids[1])) !== null,
      "both pinned copies survive",
    );
    const after = (await ui({ type: "ui:getState" })).counts.dupes;
    assert(after === before, `pinned twins are not counted (${before} -> ${after})`);
    await ui({ type: "ui:sweepDupes", scope: "all" });
    assert(
      (await getTab(ids[0])) !== null && (await getTab(ids[1])) !== null,
      "and the sweep agrees: it closes neither",
    );
    for (const id of ids) {
      await swEval(
        (tid) => new Promise((r) => chrome.tabs.update(tid, { pinned: false }, () => r())),
        id,
      );
    }
  });

  await test("diagnostics: urls only, key masked, trace present", async () => {
    await swEval(() => chrome.storage.local.set({ byokKey: "sk-secret" }));
    const diag = await ui({ type: "ui:diagnostics" });
    assert(diag.byokKey === "set", "key masked");
    assert(!JSON.stringify(diag).includes("sk-secret"), "raw key never leaves");
    assert(Array.isArray(diag.trace), "trace ring present");
    assert(diag.windows.every((w) => !("titles" in w)), "no titles in dump");
    await swEval(() => chrome.storage.local.remove("byokKey"));
  });

  await test("i18n: en default, ru and zh load with full key parity", async () => {
    const en = await swEval(async () => {
      await ttI18n.init("en");
      return ttI18n.t("actOrganize");
    });
    assert(en === "Organize now", "en loads");
    const ru = await swEval(async () => {
      const lang = await ttI18n.init("ru");
      return { lang, msg: ttI18n.t("actOrganize") };
    });
    assert(ru.lang === "ru" && ru.msg.length > 0, "ru loads");
    const zh = await swEval(async () => {
      const lang = await ttI18n.init("zh-CN");
      return { lang, msg: ttI18n.t("actOrganize") };
    });
    assert(zh.lang === "zh_CN" && zh.msg.length > 0, "zh resolves and loads");
    await swEval(async () => ttI18n.init("en"));
  });

  await test("dedup scope: window default leaves a cross-window duplicate alone; 'all' catches it", async () => {
    await resetWorld();
    const here = await openViaCommit(`${baseUrl}/scoped`, { active: false });
    const win2 = await swEval(
      () => new Promise((r) => chrome.windows.create({ url: "about:blank" }, (w) => r({ id: w.id }))),
    );
    await sleep(300);
    const there = await openViaCommit(`${baseUrl}/scoped`, { windowId: win2.id, active: false });
    await sleep(600);
    assert((await getTab(there.id)) !== null, "window scope: cross-window copy lives");
    await ui({ type: "ui:setSetting", key: "dedupScope", value: "all" });
    const thereDupe = await openViaCommit(`${baseUrl}/scoped`, { windowId: win2.id, active: false });
    await waitFor("all scope: dupe closed", async () => (await getTab(thereDupe.id)) === null);
    await ui({ type: "ui:setSetting", key: "dedupScope", value: "window" });
    await swEval((id) => new Promise((r) => chrome.windows.remove(id, () => r())), win2.id);
  });

  await test("undo organize: created groups dissolve, tabs stay, no strikes recorded", async () => {
    await resetWorld();
    // continuous mode off: the explicit Organize must be the one creating
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const a = await createTab({ url: `${baseUrl}/orgA`, active: false });
    const b = await createTab({ url: `${baseUrl}/orgB`, active: false });
    await sleep(400);
    const org = await ui({ type: "ui:organizeNow", scope: "all" });
    assert(org.groupsCreated >= 1, "group created");
    const state = await ui({ type: "ui:getState" });
    assert(state.lastOrganize && state.lastOrganize.gids.length >= 1, "lastOrganize set");
    const undo = await ui({ type: "ui:undoOrganize" });
    assert(undo.ungrouped >= 2, `ungrouped ${undo.ungrouped} >= 2`);
    assert((await getTab(a.id)).groupId === -1, "tab a loose again");
    assert((await getTab(b.id)) !== null, "tabs alive");
    const diag = await ui({ type: "ui:diagnostics" });
    assert(
      !Object.keys(diag.strikes).some((k) => k.startsWith("group:")),
      "our undo is not a user pull-out",
    );
    const aState = await tabState(a.id);
    assert(!aState.ungroupedByUser, "tab not marked user-ungrouped");
    // organize again still works (nothing retired)
    const again = await ui({ type: "ui:organizeNow", scope: "all" });
    assert(again.groupsCreated >= 1, "regrouping works after undo");
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("archive resurrection: a protected page that pops back strikes out of archiving", async () => {
    await resetWorld();
    const url = `${baseUrl}/lockedPage`;
    const future1 = Date.now() + 25 * 3600e3;
    const v1 = await openViaCommit(url, { active: false });
    await swEval((n) => globalThis.__ttTick({ now: n }), future1);
    await waitFor("archived once", async () => (await getTab(v1.id)) === null);
    // "TruePin" resurrects it: same url comes right back with a real commit
    const v2 = await openViaCommit(url, { active: false });
    await sleep(300);
    await swEval((n) => globalThis.__ttTick({ now: n }), future1 + 26 * 3600e3);
    await waitFor("archived twice", async () => (await getTab(v2.id)) === null);
    const v3 = await openViaCommit(url, { active: false });
    await sleep(300);
    await swEval((n) => globalThis.__ttTick({ now: n }), future1 + 52 * 3600e3);
    await sleep(700);
    assert((await getTab(v3.id)) !== null, "third round: key retired, tab stays");
    const diag = await ui({ type: "ui:diagnostics" });
    const struck = Object.keys(diag.strikes).find(
      (k) => k.startsWith("archive:") && k.includes("lockedPage"),
    );
    assert(struck && diag.strikes[struck].count >= 2, "archive strikes recorded");
  });

  await test("popup groups API: list, fold via command (no strike), focus", async () => {
    await resetWorld();
    const a = await openViaCommit(`${altUrl}/apiG1`, { active: false });
    const b = await openViaCommit(`${altUrl}/apiG2`, { active: false });
    await waitFor("grouped", async () => (await getTab(b.id)).groupId !== -1);
    const gid = (await getTab(b.id)).groupId;
    const state = await ui({ type: "ui:getState" });
    const listed = state.groups.find((g) => g.id === gid);
    assert(listed && listed.ours && listed.tabCount === 2, "group listed with fields");
    await ui({ type: "ui:groupCollapse", gid, collapsed: true });
    assert((await swEval((g) => chrome.tabGroups.get(g), gid)).collapsed, "folded by command");
    await ui({ type: "ui:groupsCollapseAll", collapsed: false });
    await sleep(400);
    assert(!(await swEval((g) => chrome.tabGroups.get(g), gid)).collapsed, "unfolded by command");
    const diag = await ui({ type: "ui:diagnostics" });
    assert(
      !Object.keys(diag.strikes).some((k) => k.startsWith("collapse:")),
      "popup expand is a command, not a strike",
    );
    await ui({ type: "ui:groupFocus", gid });
    await waitFor("focused member", async () => {
      const tabs = await queryTabs({ groupId: gid });
      return tabs.some((t) => t.active);
    });
  });

  await test("sort on organize: alphabetical order applied to loose tabs", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "title" });
    // three different sites (no grouping possible), shuffled titles
    const c = await openViaCommit(`${baseUrl}/zebra`, { active: false });
    const a = await openViaCommit(`${altUrl}/alpha`, { active: false });
    await sleep(300);
    await ui({ type: "ui:organizeNow", scope: "all" });
    await sleep(400);
    const tabs = (await queryTabs()).filter((t) => /alpha|zebra/.test(t.url));
    const ordered = await Promise.all(tabs.map((t) => getTab(t.id)));
    const alphaTab = ordered.find((t) => t.url.includes("alpha"));
    const zebraTab = ordered.find((t) => t.url.includes("zebra"));
    const alphaIndex = await swEval((id) => chrome.tabs.get(id).then((t) => t.index), alphaTab.id);
    const zebraIndex = await swEval((id) => chrome.tabs.get(id).then((t) => t.index), zebraTab.id);
    assert(alphaIndex < zebraIndex, `alpha (${alphaIndex}) before zebra (${zebraIndex})`);
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
  });

  await test("ungroup: one group and all groups dissolve without strikes", async () => {
    await resetWorld();
    const a = await openViaCommit(`${altUrl}/ug1`, { active: false });
    const b = await openViaCommit(`${altUrl}/ug2`, { active: false });
    await waitFor("grouped", async () => (await getTab(b.id)).groupId !== -1);
    const gid = (await getTab(b.id)).groupId;
    const one = await ui({ type: "ui:groupUngroup", gid });
    assert(one.ungrouped === 2, "one group dissolved");
    assert((await getTab(a.id)).groupId === -1 && (await getTab(b.id)) !== null, "tabs alive, loose");
    // rebuild two groups, then dissolve everything
    await ui({ type: "ui:organizeNow", scope: "all" });
    const c = await openViaCommit(`${baseUrl}/ug3`, { active: false });
    const d = await openViaCommit(`${baseUrl}/ug4`, { active: false });
    await sleep(400);
    await ui({ type: "ui:organizeNow", scope: "all" });
    const all = await ui({ type: "ui:groupsUngroupAll" });
    assert(all.ungrouped >= 4, `all dissolved (${all.ungrouped})`);
    const groupsLeft = await swEval(() => chrome.tabGroups.query({}));
    assert(groupsLeft.length === 0, "no groups left");
    const diag = await ui({ type: "ui:diagnostics" });
    assert(
      !Object.keys(diag.strikes).some((k) => k.startsWith("group:")),
      "commands never strike",
    );
  });

  await test("groups on top: organize lines groups up right after pins", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "groupsOnTop", value: true });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const loose1 = await openViaCommit(`${baseUrl}/looseFirst`, { active: false });
    const g1 = await openViaCommit(`${altUrl}/topA`, { active: false });
    const g2 = await openViaCommit(`${altUrl}/topB`, { active: false });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    await ui({ type: "ui:organizeNow", scope: "all" });
    await sleep(400);
    const gTab = await getTab(g1.id);
    assert(gTab.groupId !== -1, "grouped");
    const gIndex = await swEval((id) => chrome.tabs.get(id).then((t) => t.index), g1.id);
    const looseIndex = await swEval((id) => chrome.tabs.get(id).then((t) => t.index), loose1.id);
    assert(gIndex < looseIndex, `group (${gIndex}) before loose (${looseIndex})`);
    await ui({ type: "ui:setSetting", key: "groupsOnTop", value: false });
  });

  await test("smart Other: leftovers land in a grey catch-all group at the end", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const t1 = await createTab({ url: `${baseUrl}/themeA1` });
    const t2 = await createTab({ url: `${altUrl}/themeA2` });
    const o1 = await createTab({ url: `${baseUrl}/leftover1` });
    const o2 = await createTab({ url: `${altUrl}/leftover2` });
    await sleep(400);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        // The pool is domain-sorted, so pick indices by CONTENT, not position.
        respond: (prompt) => {
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("themeA"))
            .map((line) => parseInt(line, 10));
          return JSON.stringify({ groups: [{ name: "Theme", tabIndices: idx }] });
        },
      }),
    );
    const result = await ui({ type: "ui:smartOrganize", scope: "all" });
    assert(result.groupsCreated >= 2, `theme + Other created (${result.groupsCreated})`);
    const oTab = await getTab(o1.id);
    assert(oTab.groupId !== -1, "leftover grouped");
    const otherGroup = await swEval((g) => chrome.tabGroups.get(g), oTab.groupId);
    assert(otherGroup.title === "Other", `catch-all titled Other (got "${otherGroup.title}")`);
    assert(otherGroup.color === "grey", "catch-all grey");
    const oIndex = await swEval((id) => chrome.tabs.get(id).then((t) => t.index), o1.id);
    const tIndex = await swEval((id) => chrome.tabs.get(id).then((t) => t.index), t1.id);
    assert(oIndex > tIndex, "Other sits after the theme group");
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("smart quality gate: a half-empty answer sends the tail to site groups, not Other", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const a1 = await createTab({ url: `${baseUrl}/qa1` });
    const a2 = await createTab({ url: `${altUrl}/qa2` });
    const t1 = await createTab({ url: `${baseUrl}/tail1` });
    const t2 = await createTab({ url: `${baseUrl}/tail2` });
    const t3 = await createTab({ url: `${altUrl}/tailSolo` });
    await sleep(400);
    // the model only clusters 2 of 5: 3 unassigned > half the pool
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("page-qa"))
            .map((line) => parseInt(line, 10));
          return JSON.stringify({ groups: [{ name: "Theme", tabIndices: idx }] });
        },
      }),
    );
    const result = await ui({ type: "ui:smartOrganize", scope: "all" });
    assert(result.fellBack === true, "quality gate tripped");
    const tail1 = await getTab(t1.id);
    const tail2 = await getTab(t2.id);
    assert(
      tail1.groupId !== -1 && tail1.groupId === tail2.groupId,
      "same-site tail tabs grouped by site",
    );
    const tailGroup = await swEval((g) => chrome.tabGroups.get(g), tail1.groupId);
    assert(tailGroup.title !== "Other", `site group, not Other (got "${tailGroup.title}")`);
    const solo = await getTab(t3.id);
    if (solo.groupId !== -1) {
      const g = await swEval((gid) => chrome.tabGroups.get(gid), solo.groupId);
      const members = await queryTabs({ groupId: solo.groupId });
      throw new Error(
        `singleton grouped: "${g.title}" (${g.color}) with ${members
          .map((m) => m.url.slice(-16))
          .join(", ")}`,
      );
    }
    const { smartProgress } = await swEval(() => chrome.storage.session.get("smartProgress"));
    assert(!smartProgress, "progress cleared when done");
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("settings survive a hostile upgrade: junk normalizes, old keys map over", async () => {
    await swEval(() =>
      chrome.storage.sync.set({
        settings: {
          groupAuto: false,
          sortMode: "title",
          smartAutoAssign: true,
          smartEngine: "builtin",
          archiveAfter: "BOGUS",
          theme: 42,
          archiveAllowlist: "nope",
          nonsense: { deep: true },
          dedupScope: "all",
        },
      }),
    );
    const s = (await ui({ type: "ui:getState" })).settings;
    assert(s.autoGroup === "off", "groupAuto=false maps to off");
    assert(s.sortTabs === "title" && s.sortGroups === "title", "sortMode fans out to both axes");
    assert(s.archiveAfter === "24h", "bogus enum degrades to the default");
    assert(s.theme === "auto", "wrong type degrades to the default");
    assert(Array.isArray(s.archiveAllowlist), "allowlist is an array again");
    assert(!("nonsense" in s) && !("groupAuto" in s), "unknown and retired keys dropped");
    assert(s.dedupScope === "all", "valid values survive untouched");
    // "live" from v1.5/1.6 merges into "recent"
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "live" });
    assert(
      (await ui({ type: "ui:getState" })).settings.sortTabs === "recent",
      "live merges into recent",
    );
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
    // a bad write through the API degrades too - storage is never poisoned
    await ui({ type: "ui:setSetting", key: "archiveAfter", value: "1000years" });
    assert(
      (await ui({ type: "ui:getState" })).settings.archiveAfter === "24h",
      "bad write degraded on save",
    );
    await swEval(() => chrome.storage.sync.remove("settings"));
  });

  await test("options page: a dead engine leaves a readable page with REAL values and recovery", async () => {
    // the user's actual choices must show even with the engine down: pages
    // paint straight from storage, not from a ui:getState roundtrip
    await ui({ type: "ui:setSetting", key: "archiveAfter", value: "7d" });
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: true });
    const extUrl = (await findSwTarget()).url().replace("background.js", "options.html");
    await swEval(() => {
      globalThis.__ttFailUi = true;
    });
    const page = await browser.newPage();
    await page.goto(extUrl, { waitUntil: "networkidle0" });
    await sleep(600);
    const check = await page.evaluate(() => ({
      down: !document.getElementById("engineDown").hidden,
      body: document.getElementById("engineDown").textContent.trim().length,
      reset: document.getElementById("engineResetBtn").textContent.trim().length,
      label: document.querySelector('[data-i18n="optDupesHeader"]').textContent.trim().length,
      version: document.getElementById("version").textContent.trim().length,
      archiveAfter: document.getElementById("archiveAfter").value,
      dedup: document.getElementById("dedupAuto").checked,
      disabled: document.getElementById("archiveAfter").disabled,
      ready: document.body.classList.contains("ready"),
    }));
    assert(check.down, "engine-down card shown");
    assert(check.body > 0 && check.reset > 0, "card carries localized text");
    assert(check.label > 0, "static labels localized without the engine");
    assert(check.version > 0, "version stamped without the engine");
    assert(check.archiveAfter === "7d", `stored value painted (got ${check.archiveAfter})`);
    assert(check.dedup === true, "toggle painted from storage");
    assert(check.disabled, "controls disabled while the engine is down");
    assert(check.ready, "page revealed");
    await page.close();
    await swEval(() => {
      globalThis.__ttFailUi = false;
    });
    await ui({ type: "ui:setSetting", key: "archiveAfter", value: "24h" });
  });

  await test("options page: one centered action row, one toast, no reserved notes", async () => {
    const extUrl = (await findSwTarget()).url().replace("background.js", "options.html");
    const page = await browser.newPage();
    await page.setViewport({ width: 900, height: 900 });
    await page.goto(extUrl, { waitUntil: "networkidle0" });
    await sleep(600);
    const shape = await page.evaluate(() => {
      const row = document.querySelector(".actions");
      const buttons = [...row.querySelectorAll("button")].map((b) => b.id);
      const card = document.querySelector(".card").getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      const toast = document.getElementById("toast");
      return {
        buttons,
        centered: Math.abs((rect.left + rect.right) / 2 - (card.left + card.right) / 2) < 2,
        legacy: !!document.getElementById("dataNote") || !!document.getElementById("diagNote"),
        toastFixed: getComputedStyle(toast).position === "fixed",
        toastHidden: !toast.classList.contains("show"),
        chips: !!document.querySelector('[data-i18n="optChipsHint"]'),
      };
    });
    assert(
      shape.buttons.join(",") === "diagBtn,exportBtn,importBtn",
      `all three page actions ride one row (got ${shape.buttons})`,
    );
    assert(shape.centered, "the row is centered under the card");
    assert(!shape.legacy, "the per-button notes are gone - one voice only");
    assert(shape.toastFixed && shape.toastHidden, "the toast is out of the layout and quiet");
    assert(shape.chips, "the saved-groups explainer is on the page");
    // The toast is the ONE confirmation surface: exporting shows it.
    await page.click("#exportBtn");
    await waitFor(
      "toast confirms the export",
      async () =>
        await page.evaluate(() => {
          const el = document.getElementById("toast");
          return el.classList.contains("show") && el.textContent.trim().length > 0;
        }),
      4000,
    );
    await page.close();
  });

  await test("getState answers instantly even while the mutation queue grinds", async () => {
    await swEval(() => globalThis.__ttEnqueueSleep(2500));
    const t0 = Date.now();
    const state = await ui({ type: "ui:getState" });
    const elapsed = Date.now() - t0;
    assert(state && state.settings, "state returned");
    assert(elapsed < 800, `off-queue getState (${elapsed}ms < 800ms)`);
    const pong = await ui({ type: "ui:ping" });
    assert(pong.ok === true && pong.version.length > 0, "ping answers");
    await sleep(2600); // let the jam job drain before the next test
  });

  await test("sort axes: groups A-Z among themselves, tabs A-Z inside their group", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "title" });
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "title" });
    const z1 = await openViaCommit(`${altUrl}/zzInside`, { active: false });
    const a1 = await openViaCommit(`${altUrl}/aaInside`, { active: false });
    const m1 = await openViaCommit(`${baseUrl}/mmSiteOne`, { active: false });
    const m2 = await openViaCommit(`${baseUrl}/mmSiteTwo`, { active: false });
    await waitFor(
      "grouped",
      async () => (await getTab(a1.id)).groupId !== -1 && (await getTab(m2.id)).groupId !== -1,
    );
    await ui({ type: "ui:organizeNow", scope: "all" });
    await sleep(500);
    const idx = (id) => swEval((tid) => chrome.tabs.get(tid).then((t) => t.index), id);
    assert((await idx(a1.id)) < (await idx(z1.id)), "aa before zz inside the group");
    const altFirst = Math.min(await idx(a1.id), await idx(z1.id));
    const baseFirst = Math.min(await idx(m1.id), await idx(m2.id));
    assert(altFirst < baseFirst, `aa-group (${altFirst}) before mm-group (${baseFirst})`);
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "off" });
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
  });

  await test("recency sort: the used tab and its group surface INSTANTLY", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "recent" });
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "recent" });
    const a1 = await openViaCommit(`${altUrl}/mruA1`, { active: false });
    const a2 = await openViaCommit(`${altUrl}/mruA2`, { active: false });
    const b1 = await openViaCommit(`${baseUrl}/mruB1`, { active: false });
    const b2 = await openViaCommit(`${baseUrl}/mruB2`, { active: false });
    await waitFor(
      "grouped",
      async () => (await getTab(a2.id)).groupId !== -1 && (await getTab(b2.id)).groupId !== -1,
    );
    const idx = (id) => swEval((tid) => chrome.tabs.get(tid).then((t) => t.index), id);
    // recency is maintained from the first commit, so build the precondition
    // explicitly: use b1, it surfaces; then use b2 and watch it overtake.
    await swEval((id) => chrome.tabs.update(id, { active: true }), b1.id);
    await waitFor("b1 surfaced first", async () => (await idx(b1.id)) < (await idx(b2.id)), 2500);
    await sleep(900); // out of the cycling-guard window: the next switch is calm
    await swEval((id) => chrome.tabs.update(id, { active: true }), b2.id);
    // zero dwell on a calm switch: both moves land in well under 2.5s
    await waitFor(
      "tab surfaced in its group",
      async () => (await idx(b2.id)) < (await idx(b1.id)),
      2500,
    );
    await waitFor(
      "group surfaced in the strip",
      async () => {
        const bFirst = Math.min(await idx(b1.id), await idx(b2.id));
        const aFirst = Math.min(await idx(a1.id), await idx(a2.id));
        return bFirst < aFirst;
      },
      2500,
    );
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "off" });
  });

  await test("maintained sort: new tabs slot in alphabetically, a manual drag snaps back", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "title" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" }); // keep them loose
    const z = await openViaCommit(`${baseUrl}/zzMaint`, { active: false });
    const a = await openViaCommit(`${altUrl}/aaMaint`, { active: false });
    const idx = (id) => swEval((tid) => chrome.tabs.get(tid).then((t) => t.index), id);
    // no Organize click: the commit itself slots aa before zz
    await waitFor("aa slots before zz", async () => (await idx(a.id)) < (await idx(z.id)), 5000);
    // let the engine go quiet, then "drag" zz to the front by hand
    await sleep(1400);
    await swEval((tid) => chrome.tabs.move(tid, { index: 0 }), z.id);
    await waitFor("zz moved by hand", async () => (await idx(z.id)) < (await idx(a.id)), 2000);
    await waitFor("the invariant snaps it back", async () => (await idx(a.id)) < (await idx(z.id)), 5000);
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("maintained sort: a newborn group takes its alphabetical place", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "title" });
    const m1 = await openViaCommit(`${baseUrl}/mmFirst1`, { active: false });
    const m2 = await openViaCommit(`${baseUrl}/mmFirst2`, { active: false });
    await waitFor("mm grouped", async () => (await getTab(m2.id)).groupId !== -1);
    const a1 = await openViaCommit(`${altUrl}/aaSecond1`, { active: false });
    const a2 = await openViaCommit(`${altUrl}/aaSecond2`, { active: false });
    await waitFor("aa grouped", async () => (await getTab(a2.id)).groupId !== -1);
    const idx = (id) => swEval((tid) => chrome.tabs.get(tid).then((t) => t.index), id);
    await waitFor(
      "aa group lines up before mm group without Organize",
      async () => {
        const aFirst = Math.min(await idx(a1.id), await idx(a2.id));
        const mFirst = Math.min(await idx(m1.id), await idx(m2.id));
        return aFirst < mFirst;
      },
      5000,
    );
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "off" });
  });

  await test("options: the grouping pair moves together, both directions", async () => {
    const extUrl = (await findSwTarget()).url().replace("background.js", "options.html");
    const page = await browser.newPage();
    await page.goto(extUrl, { waitUntil: "networkidle0" });
    await sleep(400);
    await page.select("#smartEngine", "builtin");
    await sleep(350);
    let v = await page.$eval("#autoGroup", (el) => el.value);
    assert(v === "topic", `engine on flips grouping to topic (got ${v})`);
    await page.select("#smartEngine", "off");
    await sleep(350);
    v = await page.$eval("#autoGroup", (el) => el.value);
    assert(v === "site", `engine off drops grouping to site (got ${v})`);
    await page.select("#autoGroup", "topic");
    await sleep(350);
    v = await page.$eval("#smartEngine", (el) => el.value);
    assert(v === "builtin", `topic auto-picks the built-in engine (got ${v})`);
    await page.close();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("popup reorder: the final drag order lands on the strip", async () => {
    await resetWorld();
    const a1 = await openViaCommit(`${altUrl}/roA1`, { active: false });
    const a2 = await openViaCommit(`${altUrl}/roA2`, { active: false });
    const b1 = await openViaCommit(`${baseUrl}/roB1`, { active: false });
    const b2 = await openViaCommit(`${baseUrl}/roB2`, { active: false });
    await waitFor(
      "grouped",
      async () => (await getTab(a2.id)).groupId !== -1 && (await getTab(b2.id)).groupId !== -1,
    );
    const gA = (await getTab(a1.id)).groupId;
    const gB = (await getTab(b1.id)).groupId;
    const winId = (await getTab(a1.id)).windowId;
    const res = await ui({ type: "ui:groupReorder", windowId: winId, gids: [gB, gA] });
    assert(res.ok, "reorder accepted");
    const idx = (id) => swEval((tid) => chrome.tabs.get(tid).then((t) => t.index), id);
    assert((await idx(b1.id)) < (await idx(a1.id)), "B group now before A group");
  });

  await test("custom rules: a listed site routes to the user's group before site grouping", async () => {
    await resetWorld();
    const saved = await ui({
      type: "ui:customGroups:set",
      list: [{ id: "r1", name: "Video", domains: ["localhost"], hint: "", on: true }],
    });
    assert(saved.ok && saved.customGroups.length === 1, "rule saved");
    const v1 = await openViaCommit(`${altUrl}/videoPage1`, { active: false });
    await waitFor("routed", async () => (await getTab(v1.id)).groupId !== -1);
    const gid = (await getTab(v1.id)).groupId;
    const group = await swEval((g) => chrome.tabGroups.get(g), gid);
    assert(group.title === "Video", `rule group titled Video (got "${group.title}")`);
    const v2 = await openViaCommit(`${altUrl}/videoPage2`, { active: false });
    await waitFor("second joins", async () => (await getTab(v2.id)).groupId === gid);
    const plain = await openViaCommit(`${baseUrl}/plainPage`, { active: false });
    await sleep(400);
    assert((await getTab(plain.id)).groupId !== gid, "unmatched site not routed");
    await ui({ type: "ui:customGroups:set", list: [] });
  });

  await test("smart honors the user's rule group: name reserved, hint-matched tabs land there", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    await ui({
      type: "ui:customGroups:set",
      list: [{ id: "r2", name: "Research", domains: [], hint: "research papers", on: true }],
    });
    const r1 = await createTab({ url: `${baseUrl}/resPaper1` });
    const r2 = await createTab({ url: `${altUrl}/resPaper2` });
    await sleep(400);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        // answers with a LOWER-CASED name: must still map to the exact rule
        respond: (prompt) => {
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("resPaper"))
            .map((line) => parseInt(line, 10));
          return JSON.stringify({ groups: [{ name: "research", tabIndices: idx }] });
        },
      }),
    );
    const result = await ui({ type: "ui:smartOrganize", scope: "all" });
    assert(result.grouped >= 2, "tabs grouped");
    const gid = (await getTab(r1.id)).groupId;
    assert(gid !== -1 && gid === (await getTab(r2.id)).groupId, "both in one group");
    const group = await swEval((g) => chrome.tabGroups.get(g), gid);
    assert(group.title === "Research", `rule name kept exactly (got "${group.title}")`);
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:customGroups:set", list: [] });
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("topic mode: a new tab joins its topic group live; site fallback without an engine", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "topic" });
    const c1 = await createTab({ url: `${baseUrl}/catsSeed1` });
    const c2 = await createTab({ url: `${altUrl}/catsSeed2` });
    await sleep(400);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          if (prompt.includes("Pick the best topic group")) {
            return JSON.stringify({ group: 0 });
          }
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("catsSeed"))
            .map((line) => parseInt(line, 10));
          return JSON.stringify({ groups: [{ name: "Cats", tabIndices: idx }] });
        },
      }),
    );
    await ui({ type: "ui:smartOrganize", scope: "all" });
    const gid = (await getTab(c1.id)).groupId;
    assert(gid !== -1, "seed topic group exists");
    const fresh = await openViaCommit(`${baseUrl}/catsNews`, { active: false });
    await waitFor(
      "live-assigned to the topic",
      async () => (await getTab(fresh.id)).groupId === gid,
    );
    // engine gone: topic mode degrades to site grouping, never to nothing
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    const f1 = await openViaCommit(`${altUrl}/fbSite1`, { active: false });
    const f2 = await openViaCommit(`${altUrl}/fbSite2`, { active: false });
    await waitFor("site fallback grouped", async () => (await getTab(f2.id)).groupId !== -1);
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("smart incremental: batches apply as they land, one undo covers the run", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const made = [];
    for (let i = 0; i < 17; i++) {
      made.push(await createTab({ url: `${baseUrl}/multi${i < 9 ? "Alpha" : "Beta"}${i}` }));
    }
    // Wait for the world, do not hope for it: a tab that has not reported its
    // URL yet is not in the pool, and the run would legitimately group 15.
    await waitFor("all 17 tabs carry their url", async () => {
      const urls = await Promise.all(made.map(async (m) => (await getTab(m.id))?.url || ""));
      return urls.every((u) => u.includes("multi"));
    }, 10_000);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          const lines = prompt.split("\n").filter((line) => /^\d+\. /.test(line));
          const groups = [];
          for (const [name, marker] of [
            ["Alpha", "multiAlpha"],
            ["Beta", "multiBeta"],
          ]) {
            const idx = lines
              .filter((line) => line.includes(marker))
              .map((line) => parseInt(line, 10));
            if (idx.length) groups.push({ name, tabIndices: idx });
          }
          return JSON.stringify({ groups });
        },
      }),
    );
    const result = await ui({ type: "ui:smartOrganize", scope: "all" });
    assert(result.groupsCreated === 2, `two theme groups across batches (${result.groupsCreated})`);
    assert(result.grouped >= 17, `all 17 grouped (${result.grouped})`);
    const state = await ui({ type: "ui:getState" });
    assert(state.lastOrganize.gids.length === 2, "one undo record for the whole run");
    const undo = await ui({ type: "ui:undoOrganize" });
    assert(undo.ungrouped >= 17, `undo dissolves the whole run (${undo.ungrouped})`);
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("smart streaming: per-tab progress moves inside a single batch", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const n = 8;
    for (let i = 0; i < n; i++) await createTab({ url: `${baseUrl}/streamPg${i}` });
    await sleep(500);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respondStream: async (prompt, onChunk) => {
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("streamPg"))
            .map((line) => parseInt(line, 10));
          const full = JSON.stringify({ groups: [{ name: "Stream", tabIndices: idx }] });
          const mid = Math.floor(full.length * 0.55);
          onChunk(full.slice(0, mid));
          await new Promise((r) => setTimeout(r, 450));
          onChunk(full.slice(mid)); // delta-style second chunk
          await new Promise((r) => setTimeout(r, 200));
          return full;
        },
      }),
    );
    const seen = [];
    const runPromise = ui({ type: "ui:smartOrganize", scope: "all" });
    for (let i = 0; i < 12; i++) {
      const { smartProgress } = await swEval(() => chrome.storage.session.get("smartProgress"));
      if (smartProgress) seen.push(smartProgress.done);
      await sleep(60);
    }
    const result = await runPromise;
    assert(result.grouped >= n, "all streamed tabs grouped");
    assert(
      seen.some((d) => d > 0 && d < n),
      `intermediate per-tab progress observed (saw: ${seen.join(",") || "nothing"})`,
    );
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("pre-commit dedup: a fresh duplicate dies before the page even loads", async () => {
    await resetWorld();
    // the existing copy loads once (1.5s page), then sits open
    const keeper = await openViaCommit(`${baseUrl}/slowKeeper`, { active: false });
    await waitFor("keeper committed", async () => {
      const st = await tabState(keeper.id);
      return st && st.committedCount >= 1;
    });
    // a fresh tab heads to the same URL: it must be pre-empted at
    // onBeforeNavigate - far sooner than the 1.5s the page needs to commit
    const t0 = Date.now();
    const dupe = await createTab({ url: "about:blank", active: true });
    await swEval(
      (id, u) =>
        new Promise((r) =>
          chrome.tabs.update(id, { url: u }, () => {
            void chrome.runtime.lastError;
            r();
          }),
        ),
      dupe.id,
      `${baseUrl}/slowKeeper`,
    );
    await waitFor("duplicate pre-empted", async () => (await getTab(dupe.id)) === null);
    const elapsed = Date.now() - t0;
    assert(elapsed < 1200, `closed before the load could finish (${elapsed}ms < 1200ms)`);
    const keeperNow = await getTab(keeper.id);
    assert(keeperNow.active, "focus jumped to the existing copy");
  });

  await test("address-bar re-navigation: the stale copy merges INTO the user's tab", async () => {
    await resetWorld();
    const stale = await openViaCommit(`${baseUrl}/mergeTarget`, { active: false });
    // the user's tab lives in a site group and has history
    const mine = await openViaCommit(`${altUrl}/mineA`, { active: false });
    const mine2 = await openViaCommit(`${altUrl}/mineB`, { active: false });
    await waitFor("grouped", async () => (await getTab(mine.id)).groupId !== -1);
    await swEval((id) => chrome.tabs.update(id, { active: true }), mine.id);
    // navigate it for real (commits as "link" - harmless), then replay the
    // commit as TYPED: the API cannot produce a typed transition itself
    await swEval(
      (id, u) => new Promise((r) => chrome.tabs.update(id, { url: u }, () => r())),
      mine.id,
      `${baseUrl}/mergeTarget`,
    );
    await waitFor("navigated", async () => (await getTab(mine.id)).url.includes("mergeTarget"));
    await swEval(
      (id, u) => globalThis.__ttSimulateCommit({ tabId: id, url: u, transitionType: "typed" }),
      mine.id,
      `${baseUrl}/mergeTarget`,
    );
    await waitFor("stale copy merged away", async () => (await getTab(stale.id)) === null);
    assert((await getTab(mine.id)) !== null, "the user's tab survives");
    assert((await getTab(mine.id)).active, "and keeps the focus");
    const entries = await archiveEntries();
    assert(
      entries.some((e) => e.url.includes("mergeTarget") && e.reason === "merge"),
      "victim archived before closing",
    );
    // and the survivor left the now-wrong site group (localhost group,
    // 127.0.0.1 page) - the group's name stays honest
    await waitFor("released from the mismatched group", async () => (await getTab(mine.id)).groupId === -1);
  });

  await test("re-home on typed navigation: the user's rule wins, else the domain's group", async () => {
    await resetWorld();
    await ui({
      type: "ui:customGroups:set",
      list: [{ id: "rv", name: "Video", domains: ["localhost"], hint: "", on: true }],
    });
    // an old loose tab types a rule-matched URL -> re-filed into "Video"
    const t = await openViaCommit(`${baseUrl}/plainStart`, { active: false });
    await swEval(
      (id, u) => new Promise((r) => chrome.tabs.update(id, { url: u }, () => r())),
      t.id,
      `${altUrl}/videoLand`,
    );
    await waitFor("navigated", async () => (await getTab(t.id)).url.includes("videoLand"));
    await swEval(
      (id, u) => globalThis.__ttSimulateCommit({ tabId: id, url: u, transitionType: "typed" }),
      t.id,
      `${altUrl}/videoLand`,
    );
    await waitFor("re-filed by the rule", async () => (await getTab(t.id)).groupId !== -1);
    const ruleGroup = await swEval((g) => chrome.tabGroups.get(g), (await getTab(t.id)).groupId);
    assert(ruleGroup.title === "Video", `rule group (got "${ruleGroup.title}")`);
    await ui({ type: "ui:customGroups:set", list: [] });
    // no rule: an old loose tab types a URL whose domain has OUR group -> joins it
    const g1 = await openViaCommit(`${baseUrl}/homeSite1`, { active: false });
    const g2 = await openViaCommit(`${baseUrl}/homeSite2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(g2.id)).groupId !== -1);
    const siteGid = (await getTab(g2.id)).groupId;
    const j = await openViaCommit(`${altUrl}/joinerStart`, { active: false });
    await swEval(
      (id, u) => new Promise((r) => chrome.tabs.update(id, { url: u }, () => r())),
      j.id,
      `${baseUrl}/homeSite3`,
    );
    await waitFor("navigated", async () => (await getTab(j.id)).url.includes("homeSite3"));
    await swEval(
      (id, u) => globalThis.__ttSimulateCommit({ tabId: id, url: u, transitionType: "typed" }),
      j.id,
      `${baseUrl}/homeSite3`,
    );
    await waitFor("joined the domain's group", async () => (await getTab(j.id)).groupId === siteGid);
  });

  await test("closing grouped tabs is not a pull-out: no strikes, domain keeps grouping", async () => {
    await resetWorld();
    const c1 = await openViaCommit(`${altUrl}/closeG1`, { active: false });
    const c2 = await openViaCommit(`${altUrl}/closeG2`, { active: false });
    await waitFor("grouped", async () => (await getTab(c2.id)).groupId !== -1);
    // the user closes the whole group, tab by tab
    await swEval((ids) => Promise.all(ids.map((id) => chrome.tabs.remove(id))), [c1.id, c2.id]);
    await sleep(600);
    const diag = await ui({ type: "ui:diagnostics" });
    assert(
      !Object.keys(diag.strikes).some((k) => k.startsWith("group:")),
      `closures never strike (got ${JSON.stringify(diag.strikes)})`,
    );
    // and the domain still auto-groups right after
    const c3 = await openViaCommit(`${altUrl}/closeG3`, { active: false });
    const c4 = await openViaCommit(`${altUrl}/closeG4`, { active: false });
    await waitFor("regrouped", async () => (await getTab(c4.id)).groupId !== -1);
  });

  await test("zones maintained: the group block packs before loose, composed with A-Z", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "groupsOnTop", value: true });
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "title" });
    // the keeper blank is the loose tab; two groups get born after it
    const blank = (await queryTabs()).find((t) => !/^https?:/.test(t.url));
    const m1 = await openViaCommit(`${baseUrl}/mmZone1`, { active: false });
    const m2 = await openViaCommit(`${baseUrl}/mmZone2`, { active: false });
    await waitFor("mm grouped", async () => (await getTab(m2.id)).groupId !== -1);
    const a1 = await openViaCommit(`${altUrl}/aaZone1`, { active: false });
    const a2 = await openViaCommit(`${altUrl}/aaZone2`, { active: false });
    await waitFor("aa grouped", async () => (await getTab(a2.id)).groupId !== -1);
    const idx = (id) => swEval((tid) => chrome.tabs.get(tid).then((t) => t.index), id);
    await waitFor(
      "aa group first, mm group second, loose tab after the block",
      async () => {
        const aFirst = Math.min(await idx(a1.id), await idx(a2.id));
        const mFirst = Math.min(await idx(m1.id), await idx(m2.id));
        return aFirst < mFirst && mFirst < (await idx(blank.id));
      },
      6000,
    );
    // drag the loose tab to the very front by hand: the zone snaps it back
    await sleep(1400);
    await swEval((tid) => chrome.tabs.move(tid, { index: 0 }), blank.id);
    await waitFor(
      "the zone re-asserts itself",
      async () => {
        const aFirst = Math.min(await idx(a1.id), await idx(a2.id));
        return (await idx(blank.id)) > aFirst;
      },
      6000,
    );
    await ui({ type: "ui:setSetting", key: "groupsOnTop", value: false });
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "off" });
  });

  await test("layout: a settled strip stays still - the catch-all's tail is not the loose block's", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "title" });
    // Zones OFF (the default): the catch-all owns the very END of the window,
    // so the loose block ends just BEFORE it. Reading the tail as "the last N
    // tabs" declared this settled strip unsettled on every pass - each one
    // re-packed the loose tabs past "Other" and then pushed "Other" back over
    // them. Same layout, three move events, forever, in front of the user.
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const a1 = await openViaCommit(`${altUrl}/stillA1`, { active: false });
    const a2 = await openViaCommit(`${altUrl}/stillA2`, { active: false });
    await waitFor("site group born", async () => (await getTab(a2.id)).groupId !== -1);
    const windowId = (await getTab(a1.id)).windowId;
    // Two extension pages: no site to bucket them into, so they stay parked in
    // the catch-all and a second Organize has nothing left to place. What
    // remains loose is the run's blank - the tab that makes the tail a question.
    const p1 = await createTab({ url: `${extBase}options.html`, active: false });
    const p2 = await createTab({ url: `${extBase}archive.html`, active: false });
    await sleep(600);
    await ui({ type: "ui:organizeNow", scope: "window", windowId });
    await waitFor("the catch-all holds both extension pages", async () => {
      const g1 = (await getTab(p1.id)).groupId;
      return g1 !== -1 && (await getTab(p2.id)).groupId === g1;
    });
    const loose = (await queryTabs({ windowId })).filter(
      (t) => !t.pinned && t.groupId === -1 && !/^https?:/.test(t.url),
    );
    assert(loose.length === 1, `one loose tab makes the tail a question (${loose.length})`);
    await sleep(1000); // let every scheduled assert drain
    step("count the strip moves a second, already-settled Organize makes");
    await swEval(() => {
      globalThis.__ttMoveCount = 0;
      globalThis.__ttMoveProbe = () => {
        globalThis.__ttMoveCount++;
      };
      chrome.tabs.onMoved.addListener(globalThis.__ttMoveProbe);
      chrome.tabGroups.onMoved.addListener(globalThis.__ttMoveProbe);
    });
    await ui({ type: "ui:organizeNow", scope: "window", windowId });
    await sleep(900);
    const moved = await swEval(() => {
      chrome.tabs.onMoved.removeListener(globalThis.__ttMoveProbe);
      chrome.tabGroups.onMoved.removeListener(globalThis.__ttMoveProbe);
      return globalThis.__ttMoveCount;
    });
    assert(moved === 0, `a settled strip is left alone (${moved} move event(s))`);
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
  });

  await test("restart: smart topic groups re-adopt by signature - ownership survives", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const t1 = await createTab({ url: `${baseUrl}/sigTopic1` });
    const t2 = await createTab({ url: `${altUrl}/sigTopic2` });
    await sleep(400);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("sigTopic"))
            .map((line) => parseInt(line, 10));
          return JSON.stringify({ groups: [{ name: "Topic Keep", tabIndices: idx }] });
        },
      }),
    );
    await ui({ type: "ui:smartOrganize", scope: "all" });
    const gid = (await getTab(t1.id)).groupId;
    assert(gid !== -1, "smart group exists");
    await swEval(() => globalThis.__ttSimulateReload());
    await waitFor("re-settled", async () => (await ui({ type: "ui:getState" })).settled);
    await forceSettle();
    const diag = await ui({ type: "ui:diagnostics" });
    assert(
      diag.ourGroups[String(gid)] && diag.ourGroups[String(gid)].smart === true,
      "smart group re-adopted as ours after the restart",
    );
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("Other sweeps everything: extension pages land in the catch-all", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const p1 = await createTab({ url: `${extBase}options.html`, active: false });
    const p2 = await createTab({ url: `${extBase}archive.html`, active: false });
    const h1 = await createTab({ url: `${baseUrl}/webTheme1` });
    const h2 = await createTab({ url: `${altUrl}/webTheme2` });
    await sleep(500);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("webTheme"))
            .map((line) => parseInt(line, 10));
          return JSON.stringify({ groups: [{ name: "Web", tabIndices: idx }] });
        },
      }),
    );
    await ui({ type: "ui:smartOrganize", scope: "all" });
    await waitFor(
      "extension pages grouped together",
      async () =>
        (await getTab(p1.id)).groupId !== -1 &&
        (await getTab(p2.id)).groupId === (await getTab(p1.id)).groupId,
    );
    const other = await swEval((g) => chrome.tabGroups.get(g), (await getTab(p1.id)).groupId);
    assert(other.title === "Other", `the catch-all holds them (got "${other.title}")`);
    assert((await getTab(h1.id)).groupId !== (await getTab(p1.id)).groupId, "web theme separate");
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("topic mode + Other: an unmatched new tab joins the catch-all, never stays loose", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "topic" });
    // seed a topic group so the catch-all is not the only group around
    const s1 = await createTab({ url: `${baseUrl}/seedTopicA` });
    const s2 = await createTab({ url: `${altUrl}/seedTopicB` });
    await sleep(400);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          if (prompt.includes("Pick the best topic group")) {
            return JSON.stringify({ group: null }); // fits nothing
          }
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("seedTopic"))
            .map((line) => parseInt(line, 10));
          return JSON.stringify({ groups: [{ name: "Seeded", tabIndices: idx }] });
        },
      }),
    );
    await ui({ type: "ui:smartOrganize", scope: "all" });
    // two fresh tabs the model refuses to place: they must land in Other
    const l1 = await openViaCommit(`${baseUrl}/lonelyOne`, { active: false });
    const l2 = await openViaCommit(`${altUrl}/lonelyTwo`, { active: false });
    await waitFor(
      "both lonely tabs grouped",
      async () => (await getTab(l1.id)).groupId !== -1 && (await getTab(l2.id)).groupId !== -1,
      8000,
    );
    const g = await swEval((gid) => chrome.tabGroups.get(gid), (await getTab(l2.id)).groupId);
    assert(g.title === "Other", `the catch-all took them (got "${g.title}")`);
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("stale smart flags never outlive the worker; resume takes automation back", async () => {
    await resetWorld();
    // a killed worker mid-run used to leave these behind: popup frozen on
    // "Grouping...", Smart Organize blocked for ten minutes
    await swEval(() =>
      chrome.storage.session.set({
        smartProgress: { done: 3, total: 70 },
        smartRunning: Date.now(),
      }),
    );
    await swEval(() => globalThis.__ttSimulateReload());
    await waitFor("re-settled", async () => (await ui({ type: "ui:getState" })).settled);
    const state = await ui({ type: "ui:getState" });
    assert(!state.smartProgress, "stale progress cleared by the fresh worker");
    const { smartRunning } = await swEval(() => chrome.storage.session.get("smartRunning"));
    assert(!smartRunning, "stale running flag cleared - smart is not blocked");
    // retired automation is visible and revocable
    await swEval(() =>
      chrome.storage.session.set({
        strikes: { "dedup:http://x/y": { count: 2, lastAt: Date.now() } },
        pausedUntil: Date.now() + 60_000,
      }),
    );
    const struck = await ui({ type: "ui:getState" });
    assert(struck.retired === 1, `retired classes surfaced (got ${struck.retired})`);
    assert(struck.paused === true, "pause surfaced");
    await ui({ type: "ui:resumeAutomation" });
    const back = await ui({ type: "ui:getState" });
    assert(back.retired === 0 && back.paused === false, "resume clears both");
  });

  await test("diagnostics answers off-queue while the mutation queue grinds", async () => {
    await swEval(() => globalThis.__ttEnqueueSleep(2500));
    const t0 = Date.now();
    const dump = await ui({ type: "ui:diagnostics" });
    const elapsed = Date.now() - t0;
    assert(dump && dump.version && Array.isArray(dump.trace), "dump returned");
    assert(elapsed < 800, `off-queue diagnostics (${elapsed}ms < 800ms)`);
    await sleep(2600); // let the jam drain
  });

  await test("dedup covers any real page: three file:// copies collapse to one", async () => {
    await resetWorld();
    const fileUrl = `file://${filePagePath}`;
    const first = await openViaCommit(fileUrl, { active: false });
    await waitFor("first file tab committed", async () => {
      const st = await tabState(first.id);
      return st && st.key;
    });
    const st = await tabState(first.id);
    assert(st.key.startsWith("file://"), `file pages get an identity (got ${st.key})`);
    // two more copies: both must be pre-empted, exactly like a website
    const dupe1 = await openViaCommit(fileUrl, { active: false });
    await waitFor("second copy closed", async () => (await getTab(dupe1.id)) === null);
    const dupe2 = await openViaCommit(fileUrl, { active: false });
    await waitFor("third copy closed", async () => (await getTab(dupe2.id)) === null);
    assert((await getTab(first.id)) !== null, "the original stays");
    // and the sweep counts them as duplicates too
    const c1 = await createTab({ url: fileUrl, active: false });
    const c2 = await createTab({ url: fileUrl, active: false });
    await sleep(500);
    const state = await ui({ type: "ui:getState" });
    assert(state.counts.dupes >= 2, `counter sees file dupes (got ${state.counts.dupes})`);
    const swept = await ui({ type: "ui:sweepDupes", scope: "all" });
    assert(swept.closed >= 2, `sweep closed them (${swept.closed})`);
    const left = (await queryTabs()).filter((t) => t.url.startsWith("file://"));
    assert(left.length === 1, `exactly one copy survives (got ${left.length})`);
    // never archived, and never an archive row we cannot honour: a local page
    // is not restorable, so we do not promise it back
    assert(
      !(await archiveEntries()).some((e) => e.url.startsWith("file://")),
      "no file:// rows in the archive",
    );
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 30 * 3600e3);
    await sleep(600);
    assert((await getTab(left[0].id)) !== null, "file page not archived by the stale scan");
  });

  await test("Other without AI: site grouping parks strays, a real site group wins them back", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    // two lone domains: neither can form a site group (min size 2)
    const solo1 = await openViaCommit(`${baseUrl}/soloAlpha`, { active: false });
    const solo2 = await openViaCommit(`${altUrl}/soloBeta`, { active: false });
    await waitFor(
      "strays parked in Other with no AI in sight",
      async () => (await getTab(solo1.id)).groupId !== -1 && (await getTab(solo2.id)).groupId !== -1,
      8000,
    );
    const gid = (await getTab(solo1.id)).groupId;
    const other = await swEval((g) => chrome.tabGroups.get(g), gid);
    assert(other.title === "Other" && other.color === "grey", `grey Other (got "${other.title}")`);
    assert((await getTab(solo2.id)).groupId === gid, "both in the same catch-all");
    // a second tab of solo1's domain arrives: the real site group is born and
    // takes its tab back out of Other
    const peer = await openViaCommit(`${baseUrl}/soloAlphaPeer`, { active: false });
    await waitFor(
      "site group born from the catch-all",
      async () => {
        const t = await getTab(peer.id);
        const s = await getTab(solo1.id);
        return t.groupId !== -1 && t.groupId !== gid && s.groupId === t.groupId;
      },
      8000,
    );
    const siteGroup = await swEval((g) => chrome.tabGroups.get(g), (await getTab(peer.id)).groupId);
    assert(siteGroup.title !== "Other", `real site group (got "${siteGroup.title}")`);
    assert((await getTab(solo2.id)).groupId === gid, "the other stray stays in Other");
  });

  await test("organize reclaims Other: the button sees the parking lot", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    // two lone domains park in Other (no site group can form from singletons)
    const a1 = await openViaCommit(`${baseUrl}/reclaimA`, { active: false });
    const b1 = await openViaCommit(`${altUrl}/reclaimB`, { active: false });
    await waitFor("parked", async () => (await getTab(a1.id)).groupId !== -1, 8000);
    const otherGid = (await getTab(a1.id)).groupId;
    // a second tab of a1's domain arrives while grouping is OFF: it stays put
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const a2 = await createTab({ url: `${baseUrl}/reclaimA2`, active: false });
    await sleep(500);
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    // the user presses Organize: it must look INSIDE Other, not past it
    await ui({ type: "ui:organizeNow", scope: "all" });
    await waitFor(
      "site group born out of the catch-all",
      async () => {
        const t1 = await getTab(a1.id);
        const t2 = await getTab(a2.id);
        return t1.groupId !== -1 && t1.groupId !== otherGid && t1.groupId === t2.groupId;
      },
      6000,
    );
    assert((await getTab(b1.id)).groupId === otherGid, "the true stray stays parked");
  });

  await test("AI on never resurrects grouping the user turned off", async () => {
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    const s1 = (await ui({ type: "ui:getState" })).settings;
    assert(s1.autoGroup === "off", `grouping stays off (got ${s1.autoGroup})`);
    assert(s1.smartEngine === "builtin", "the engine choice is remembered");
    // and the pairing itself lives in the engine, with no page open
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "topic" });
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    const s2 = (await ui({ type: "ui:getState" })).settings;
    assert(s2.autoGroup === "site", `engine off drops grouping to site (got ${s2.autoGroup})`);
    const back = await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    assert(back.settings.autoGroup === "topic", "engine on flips grouping to topic");
    assert(back.settings.smartEngine === "builtin", "the answer carries both keys");
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("a new rule drains Other on the next tick, without a click", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    const v1 = await openViaCommit(`${altUrl}/ruleDrain1`, { active: false });
    const p1 = await openViaCommit(`${baseUrl}/plainStray`, { active: false });
    await waitFor("parked", async () => (await getTab(v1.id)).groupId !== -1, 8000);
    const otherGid = (await getTab(v1.id)).groupId;
    // the user writes a rule that matches one of the parked tabs
    await ui({
      type: "ui:customGroups:set",
      list: [{ id: "rd", name: "Video", domains: ["localhost"], hint: "", on: true }],
    });
    await swEval(() => globalThis.__ttTick({}));
    await waitFor(
      "the rule reclaims its tab from the parking lot",
      async () => {
        const t = await getTab(v1.id);
        if (t.groupId === -1 || t.groupId === otherGid) return false;
        const g = await swEval((gid) => chrome.tabGroups.get(gid), t.groupId);
        return g.title === "Video";
      },
      6000,
    );
    assert((await getTab(p1.id)).groupId === otherGid, "the unmatched stray stays");
    await ui({ type: "ui:customGroups:set", list: [] });
  });

  await test("the review is idempotent and quiet: no work when nothing changed", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    const t1 = await openViaCommit(`${baseUrl}/idemA`, { active: false });
    const t2 = await openViaCommit(`${baseUrl}/idemB`, { active: false });
    await waitFor("site group", async () => (await getTab(t2.id)).groupId !== -1);
    const snap = async () =>
      JSON.stringify((await queryTabs()).map((t) => [t.id, t.groupId, t.index]).sort());
    const before = await snap();
    await swEval(() => globalThis.__ttTick({}));
    await sleep(400);
    await swEval(() => globalThis.__ttTick({}));
    await sleep(400);
    assert((await snap()) === before, "two ticks moved nothing");
  });

  await test("topic mode: the automatic review never mints site groups (no churn loop)", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "topic" });
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: () => JSON.stringify({ groups: [] }), // the model declines everything
      }),
    );
    const c1 = await openViaCommit(`${baseUrl}/churnA`, { active: false });
    const c2 = await openViaCommit(`${baseUrl}/churnB`, { active: false });
    const c3 = await openViaCommit(`${baseUrl}/churnC`, { active: false });
    await waitFor("parked in Other", async () => (await getTab(c3.id)).groupId !== -1, 8000);
    const otherGid = (await getTab(c3.id)).groupId;
    const g = await swEval((gid) => chrome.tabGroups.get(gid), otherGid);
    assert(g.title === "Other", `they sit in the catch-all (got "${g.title}")`);
    // force the review: in topic mode it must do rules only - a site group
    // here would be dissolved by the next smart run, forever
    await ui({ type: "ui:setSetting", key: "otherGroup", value: true });
    await swEval(() => globalThis.__ttTick({}));
    await sleep(600);
    for (const t of [c1, c2, c3]) {
      assert((await getTab(t.id)).groupId === otherGid, "still parked, no site group minted");
    }
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("the review respects hands-off tabs and stays mute while paused", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    const h1 = await openViaCommit(`${altUrl}/handsA`, { active: false });
    const h2 = await openViaCommit(`${altUrl}/handsB`, { active: false });
    await waitFor("grouped", async () => (await getTab(h2.id)).groupId !== -1);
    // the user pulls h1 out by hand: it must never be re-grouped
    await swEval((id) => chrome.tabs.ungroup([id]), h1.id);
    await sleep(500);
    await swEval(() => globalThis.__ttForceSettle());
    await ui({ type: "ui:customGroups:set", list: [] }); // bump the generation
    await swEval(() => globalThis.__ttTick({}));
    await sleep(700);
    assert((await getTab(h1.id)).groupId === -1, "hands-off tab left alone by the review");
    // paused: zero moves
    await swEval(() => chrome.storage.session.set({ pausedUntil: Date.now() + 60_000 }));
    const p1 = await openViaCommit(`${baseUrl}/pausedStray1`, { active: false });
    const p2 = await openViaCommit(`${baseUrl}/pausedStray2`, { active: false });
    await swEval(() => globalThis.__ttTick({}));
    await sleep(600);
    assert((await getTab(p1.id)).groupId === -1 && (await getTab(p2.id)).groupId === -1,
      "the review is silent while automation is paused");
    await swEval(() => chrome.storage.session.set({ pausedUntil: 0 }));
  });

  await test("a background review never clobbers the user's undo", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const u1 = await createTab({ url: `${baseUrl}/undoKeepA`, active: false });
    const u2 = await createTab({ url: `${baseUrl}/undoKeepB`, active: false });
    await sleep(500);
    await ui({ type: "ui:organizeNow", scope: "all" });
    const mine = (await ui({ type: "ui:getState" })).lastOrganize;
    assert(mine && mine.gids.length >= 1, "the user's run is remembered");
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" }); // bumps the generation
    await swEval(() => globalThis.__ttTick({}));
    await sleep(700);
    const after = (await ui({ type: "ui:getState" })).lastOrganize;
    assert(
      JSON.stringify(after.gids) === JSON.stringify(mine.gids),
      "the review owns no undo slot - the user's click still does",
    );
  });

  await test("Organize on Other: no AI needed to file by domain", async () => {
    await resetWorld();
    // topic mode with a model that clusters nothing: the strays pile up in
    // the parking lot - the exact state a user then switches away from
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "topic" });
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) =>
          prompt.includes("Pick the best topic group")
            ? JSON.stringify({ group: null })
            : JSON.stringify({ groups: [] }),
      }),
    );
    const s1 = await openViaCommit(`${baseUrl}/siteOtherA`, { active: false });
    const s2 = await openViaCommit(`${baseUrl}/siteOtherB`, { active: false });
    await waitFor("both parked in Other", async () => {
      const [a, b] = [await getTab(s1.id), await getTab(s2.id)];
      return a.groupId !== -1 && a.groupId === b.groupId;
    }, 8000);
    const otherGid = (await getTab(s1.id)).groupId;
    const winId = (await getTab(s1.id)).windowId;
    // AI off (the pair rule drops grouping back to site), then the row's own
    // Organize: same domain, so a real site group must win them back
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    assert(
      (await ui({ type: "ui:getState" })).settings.autoGroup === "site",
      "the engine paired AI-off back to site grouping",
    );
    const res = await ui({ type: "ui:reviewOther", windowId: winId });
    assert(res.grouped >= 2, `filed without a model (${res.grouped})`);
    const gid = (await getTab(s1.id)).groupId;
    assert(gid !== -1 && gid !== otherGid, "they left the parking lot");
    assert((await getTab(s2.id)).groupId === gid, "both landed in the same site group");
    // and it is undoable, like every explicit run
    const last = (await ui({ type: "ui:getState" })).lastOrganize;
    assert(last && last.gids.includes(gid), "the user's run owns the undo slot");
  });

  await test("Organize on Other: one AI question, asked once", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "topic" });
    await swEval(() => {
      globalThis.__aiCalls = 0;
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          globalThis.__aiCalls++;
          if (prompt.includes("Pick the best topic group")) return JSON.stringify({ group: null });
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("catsPage"))
            .map((line) => parseInt(line, 10));
          return idx.length
            ? JSON.stringify({ groups: [{ name: "Cats", tabIndices: idx }] })
            : JSON.stringify({ groups: [] });
        },
      });
    });
    const c1 = await openViaCommit(`${baseUrl}/catsPageOne`, { active: false });
    const c2 = await openViaCommit(`${altUrl}/catsPageTwo`, { active: false });
    await waitFor("parked in Other", async () => (await getTab(c2.id)).groupId !== -1, 8000);
    const otherGid = (await getTab(c2.id)).groupId;
    const winId = (await getTab(c1.id)).windowId;
    // the question nothing else asks: do these strays form a topic TOGETHER?
    const res = await ui({ type: "ui:reviewOther", windowId: winId });
    assert(res.grouped >= 2, `the review pulled them out (${res.grouped})`);
    const gid = (await getTab(c1.id)).groupId;
    assert(gid !== -1 && gid !== otherGid, "they left the parking lot");
    const g = await swEval((id) => chrome.tabGroups.get(id), gid);
    assert(g.title === "Cats", `a real topic (got "${g.title}")`);
    // same pool, same topics: the model is not woken again
    const callsBefore = await swEval(() => globalThis.__aiCalls);
    const again = await ui({ type: "ui:reviewOther", windowId: winId });
    assert(again.grouped === 0, "nothing to do the second time");
    assert(
      (await swEval(() => globalThis.__aiCalls)) === callsBefore,
      "the same question is never asked twice",
    );
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("sortAuto off: a manual drag stays put, Organize still sorts", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "title" });
    await ui({ type: "ui:setSetting", key: "sortAuto", value: false });
    const z = await openViaCommit(`${baseUrl}/zzManual`, { active: false });
    const a = await openViaCommit(`${altUrl}/aaManual`, { active: false });
    const idx = (id) => swEval((tid) => chrome.tabs.get(tid).then((t) => t.index), id);
    await sleep(1200);
    // nothing maintains the order now: drag zz to the front and it stays
    await swEval((tid) => chrome.tabs.move(tid, { index: 0 }), z.id);
    await sleep(1500);
    assert((await idx(z.id)) < (await idx(a.id)), "no snap-back while sortAuto is off");
    // but the button still sorts on demand
    await ui({ type: "ui:organizeNow", scope: "all" });
    await waitFor("Organize applies the order", async () => (await idx(a.id)) < (await idx(z.id)), 5000);
    await ui({ type: "ui:setSetting", key: "sortAuto", value: true });
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("popup: a managed order retires the grip, never its column", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "off" });
    const g1 = await openViaCommit(`${baseUrl}/gripOne`, { active: false });
    const g2 = await openViaCommit(`${baseUrl}/gripTwo`, { active: false });
    await waitFor("a group to list", async () => (await getTab(g2.id)).groupId !== -1, 8000);
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    const measure = async () => {
      await page.goto(`${extBase}popup.html`, { waitUntil: "networkidle0" });
      await sleep(600);
      return page.evaluate(() => {
        const row = document.querySelector(".group-row");
        if (!row) return null;
        const grip = row.querySelector(".grip");
        const dot = row.querySelector(".dot");
        return {
          dotX: Math.round(dot.getBoundingClientRect().x),
          shown: getComputedStyle(grip).visibility !== "hidden",
          draggable: grip.draggable,
        };
      });
    };
    const free = await measure();
    assert(free, "the popup lists our group");
    assert(free.shown && free.draggable, "a free order can be dragged by the grip");
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "title" });
    const managed = await measure();
    assert(!managed.shown && !managed.draggable, "a managed order does not pretend to drag");
    assert(
      managed.dotX === free.dotX,
      `the rows hold their column either way (${free.dotX} -> ${managed.dotX})`,
    );
    await page.close();
    await ui({ type: "ui:setSetting", key: "sortGroups", value: "off" });
  });

  await test("popup: a second window does not skew the hero row", async () => {
    await resetWorld();
    // A real PAGE in the second window: a lone about:blank there is a loose
    // scratch the instant-collapse may legally eat when puppeteer's newPage
    // (itself born as about:blank, focused) lands in that window - and a
    // window whose last tab dies closes itself under the cleanup.
    const win = await swEval(
      (u) => new Promise((r) => chrome.windows.create({ url: u }, (w) => r({ id: w.id }))),
      `${baseUrl}/heroSecondWin`,
    );
    await sleep(800);
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    await page.setViewport({ width: 344, height: 900, deviceScaleFactor: 1 });
    await page.goto(`${extBase}popup.html`, { waitUntil: "networkidle0" });
    await sleep(700);
    // Measured at the counts a real browser reaches, not the two tabs this
    // fixture happens to hold: the old markup only skewed once the number was
    // wide enough to push its column past its share (55 tabs did it).
    const measure = (tabs) =>
      page.evaluate((n) => {
        if (n) document.getElementById("tabCount").textContent = n;
        const stats = [...document.querySelectorAll(".stat")];
        const win = document.getElementById("winCount");
        const lh = parseFloat(getComputedStyle(win).lineHeight) || 12;
        return {
          qualifier: win.textContent,
          // the qualifier is a note under the label, on its own single line -
          // never a phrase broken across two
          lines: win.textContent ? Math.round(win.getBoundingClientRect().height / lh) : 0,
          widths: stats.map((s) => Math.round(s.getBoundingClientRect().width)),
          offCenter: stats.map((s) => {
            const c = s.getBoundingClientRect();
            const num = s.querySelector(".n").getBoundingClientRect();
            return Math.round(num.x + num.width / 2 - (c.x + c.width / 2));
          }),
          overflow: document.body.scrollWidth > document.body.clientWidth,
        };
      }, tabs);
    const live = await measure(null);
    assert(live.qualifier.length > 0, "the window count is stated");
    assert(live.lines === 1, `the qualifier holds one line (got "${live.qualifier}")`);
    for (const tabs of [null, "55", "555"]) {
      const hero = await measure(tabs);
      const what = tabs ? `${tabs} tabs` : "as rendered";
      assert(
        new Set(hero.widths).size === 1,
        `four equal columns at ${what} (${hero.widths.join("/")})`,
      );
      assert(
        hero.offCenter.every((d) => Math.abs(d) <= 1),
        `every number centered in its column at ${what} (${hero.offCenter.join("/")})`,
      );
      assert(!hero.overflow, `the popup never scrolls sideways at ${what}`);
    }
    await page.close();
    await swEval((id) => chrome.windows.remove(id), win.id);
  });

  await test("popup: the order controls name the mode and write it through", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    await page.goto(`${extBase}popup.html`, { waitUntil: "networkidle0" });
    await sleep(600);
    // "Off" named the absence of a feature; the mode is "Manual" - the user
    // arranges them, and that is an answer, not a missing one.
    const labels = await page.evaluate(() =>
      [...document.querySelectorAll("#sortGroups option, #sortTabs option")]
        .filter((o) => o.value === "off")
        .map((o) => o.textContent),
    );
    assert(labels.length === 2, "both order selects live in the popup");
    assert(
      labels.every((l) => l === "Manual"),
      `the free order is named, not negated (got ${JSON.stringify(labels)})`,
    );
    await page.select("#sortTabs", "title");
    await sleep(500);
    assert(
      (await ui({ type: "ui:getState" })).settings.sortTabs === "title",
      "the popup writes the order straight to the engine",
    );
    await page.close();
    await ui({ type: "ui:setSetting", key: "sortTabs", value: "off" });
  });

  await test("popup: the catch-all and groups-at-front switches write through, and dim honestly", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    await ui({ type: "ui:setSetting", key: "groupsOnTop", value: false });
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    await page.goto(`${extBase}popup.html`, { waitUntil: "networkidle0" });
    await sleep(600);
    // Layout switch: independent of routing, so it is never dimmed.
    await page.click("#groupsOnTopToggle");
    await sleep(400);
    assert(
      (await ui({ type: "ui:getState" })).settings.groupsOnTop === true,
      "groups-at-front writes straight to the engine",
    );
    // Routing child: with grouping off it governs nothing and says so.
    await page.click("#otherToggle");
    await sleep(400);
    assert(
      (await ui({ type: "ui:getState" })).settings.otherGroup === false,
      "the catch-all writes straight to the engine",
    );
    await page.click("#groupToggle");
    await sleep(500);
    const dimmed = await page.evaluate(() => ({
      other: document.getElementById("otherToggle").disabled,
      ai: document.getElementById("aiToggle").disabled,
      row: document.getElementById("otherRow").classList.contains("disabled"),
      onTop: document.getElementById("groupsOnTopToggle").disabled,
    }));
    assert(dimmed.other && dimmed.ai && dimmed.row, "both grouping children dim with the parent");
    assert(!dimmed.onTop, "the layout switch stays live");
    await page.close();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    await ui({ type: "ui:setSetting", key: "otherGroup", value: true });
    await ui({ type: "ui:setSetting", key: "groupsOnTop", value: false });
  });

  await test("popup: the scroll region carries its own overlay bar, never a reserved lane", async () => {
    await resetWorld();
    const extBase = (await findSwTarget()).url().replace("background.js", "");
    const page = await browser.newPage();
    await page.goto(`${extBase}popup.html`, { waitUntil: "networkidle0" });
    await sleep(600);
    const geom = await page.evaluate(() => {
      const scroll = document.getElementById("scroll");
      const host = scroll.parentElement;
      const thumb = document.getElementById("ttThumb");
      scroll.scrollTop = scroll.scrollHeight; // force the thumb to lay out
      return {
        native: scroll.offsetWidth - scroll.clientWidth, // 0 = no lane stolen
        full: scroll.clientWidth === host.clientWidth,
        overlayOnTop: getComputedStyle(thumb.parentElement).position === "absolute",
        scrollable: scroll.scrollHeight - scroll.clientHeight > 1,
      };
    });
    assert(geom.native === 0, `no native scrollbar lane (got ${geom.native}px)`);
    assert(geom.full, "the list keeps the full width of its host");
    assert(geom.overlayOnTop, "the bar is drawn over the content, not beside it");
    await page.close();
  });

  // --- 1.15.0: universal re-home, blank hygiene, twin guard --------------------
  // (specs: nav-rehome, blank-collapse, native-groups-compat)

  // Fabricate one of OUR groups straight in the registry: the engine's own
  // creation paths are exercised elsewhere; these contracts need a group of a
  // chosen KIND (smart topic / Other) without dragging the AI machinery in.
  const fabricateOurGroup = async (tabIds, patch) => {
    const gid = await swEval((ids) => chrome.tabs.group({ tabIds: ids }), tabIds);
    await swEval(
      (g, t, c) => chrome.tabGroups.update(g, { title: t, color: c }),
      gid,
      patch.title,
      patch.color || "blue",
    );
    await swEval(
      async (g, entry) => {
        const { ourGroups = {} } = await chrome.storage.session.get("ourGroups");
        const live = await chrome.tabGroups.get(g);
        ourGroups[g] = {
          domain: null,
          title: live.title,
          color: live.color,
          windowId: live.windowId,
          createdAt: Date.now(),
          lastTouchedAt: Date.now(),
          collapsedByUs: false,
          smart: false,
          other: false,
          customId: null,
          ...entry,
        };
        await chrome.storage.session.set({ ourGroups });
      },
      gid,
      patch,
    );
    return gid;
  };
  const typedCommit = (tabId, url) =>
    swEval(
      (id, u) => globalThis.__ttSimulateCommit({ tabId: id, url: u, transitionType: "typed" }),
      tabId,
      url,
    );
  const realNav = async (tabId, url, marker) => {
    await swEval(
      (id, u) => new Promise((r) => chrome.tabs.update(id, { url: u }, () => r())),
      tabId,
      url,
    );
    await waitFor("navigated", async () => ((await getTab(tabId)) || {}).url.includes(marker));
  };
  const newBlank = (opts = {}) => swEval((o) => chrome.tabs.create(o), opts);

  await test("re-home: a typed navigation leaves a topic group for the domain's group", async () => {
    await resetWorld();
    const d1 = await openViaCommit(`${baseUrl}/reTg1`, { active: false });
    const d2 = await openViaCommit(`${baseUrl}/reTg2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(d2.id)).groupId !== -1);
    const siteGid = (await getTab(d2.id)).groupId;
    const s1 = await openViaCommit(`${altUrl}/reTopicSeed`, { active: false });
    await fabricateOurGroup([s1.id], { title: "Research", smart: true });
    await realNav(s1.id, `${baseUrl}/reTyped`, "reTyped");
    await typedCommit(s1.id, `${baseUrl}/reTyped`);
    await waitFor(
      "left the topic for the domain's group",
      async () => (await getTab(s1.id)).groupId === siteGid,
    );
  });

  await test("re-home: typed with no destination parks into the existing Other", async () => {
    await resetWorld();
    const v = await openViaCommit(`${altUrl}/rePark`, { active: false });
    await fabricateOurGroup([v.id], { title: "Trip", smart: true, color: "green" });
    const seed = await openViaCommit(`${altUrl}/reOtherSeed`, { active: false });
    const otherGid = await fabricateOurGroup([seed.id], {
      title: "Other",
      smart: true,
      other: true,
      color: "grey",
    });
    // A typed JUMP to a different domain is a new intent even with no engine
    // to consult - the topic releases the tab and the catch-all takes it.
    // Simulate the typed commit directly: a prior real navigation would burn
    // the prevDomain jump signal on itself (a harness artifact a real
    // address-bar keystroke does not have).
    await typedCommit(v.id, `${baseUrl}/reParkLanding`);
    await waitFor("parked into Other", async () => (await getTab(v.id)).groupId === otherGid);
  });

  await test("re-home: typed joins an existing topic via the engine", async () => {
    await resetWorld();
    // build the world in SITE mode first, so nothing gets AI-routed early
    const v1 = await openViaCommit(`${baseUrl}/reAi1`, { active: false });
    const v2 = await openViaCommit(`${baseUrl}/reAi2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(v2.id)).groupId !== -1);
    const r1 = await openViaCommit(`${altUrl}/reResearchSeed`, { active: false });
    const topicGid = await fabricateOurGroup([r1.id], { title: "Research", smart: true });
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: () => JSON.stringify({ group: 0 }),
      }),
    );
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "byok" }); // pairs autoGroup=topic
    const fileUrl = `file://${filePagePath}`;
    await realNav(v2.id, fileUrl, "truetabs-e2e-page");
    await typedCommit(v2.id, fileUrl);
    await waitFor(
      "joined the existing topic the engine picked",
      async () => (await getTab(v2.id)).groupId === topicGid,
    );
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
  });

  await test("re-home: link browsing keeps membership and only starts the clock", async () => {
    await resetWorld();
    const a1 = await openViaCommit(`${baseUrl}/reLink1`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/reLink2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(a2.id)).groupId !== -1);
    const gid = (await getTab(a2.id)).groupId;
    await realNav(a2.id, `${altUrl}/reWandered`, "reWandered"); // commits as link
    await sleep(500);
    assert((await getTab(a2.id)).groupId === gid, "still in its group");
    const mark = (await tabState(a2.id)) || {};
    assert(mark.mismatch != null, "the at-rest clock is running");
    // wandering back clears the clock
    await realNav(a2.id, `${baseUrl}/reHomeAgain`, "reHomeAgain");
    await sleep(400);
    const cleared = (await tabState(a2.id)) || {};
    assert(cleared.mismatch == null, "returning to the group's domain clears the mark");
  });

  await test("re-home: a link mismatch at rest re-files by the standing orders", async () => {
    await resetWorld();
    const a1 = await openViaCommit(`${baseUrl}/reRest1`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/reRest2`, { active: false });
    await waitFor("site group A", async () => (await getTab(a2.id)).groupId !== -1);
    const b1 = await openViaCommit(`${altUrl}/reDest1`, { active: false });
    const b2 = await openViaCommit(`${altUrl}/reDest2`, { active: false });
    await waitFor("site group B", async () => (await getTab(b2.id)).groupId !== -1);
    const destGid = (await getTab(b2.id)).groupId;
    await realNav(a2.id, `${altUrl}/reMoved`, "reMoved");
    await sleep(400);
    const future = Date.now() + 3 * 60_000;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor(
      "re-filed into the new domain's group",
      async () => (await getTab(a2.id)).groupId === destGid,
    );
  });

  await test("re-home: an active tab is immune to the at-rest pass", async () => {
    await resetWorld();
    const a1 = await openViaCommit(`${baseUrl}/reAct1`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/reAct2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(a2.id)).groupId !== -1);
    const gid = (await getTab(a2.id)).groupId;
    await realNav(a2.id, `${altUrl}/reActMoved`, "reActMoved");
    await sleep(400);
    await swEval((id) => chrome.tabs.update(id, { active: true }), a2.id);
    const future = Date.now() + 3 * 60_000;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await sleep(500);
    assert((await getTab(a2.id)).groupId === gid, "still in its group while the user is on it");
  });

  await test("re-home: a protected group never releases a tab", async () => {
    await resetWorld();
    const p1 = await openViaCommit(`${baseUrl}/rePro1`, { active: false });
    const p2 = await openViaCommit(`${baseUrl}/rePro2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(p2.id)).groupId !== -1);
    const gid = (await getTab(p2.id)).groupId;
    const title = (await swEval((g) => chrome.tabGroups.get(g), gid)).title;
    const r = await ui({ type: "ui:protectGroup", title, on: true });
    assert(r.ok && r.settings.protectedGroups.includes(title), "the lock landed in settings");
    await realNav(p2.id, `${altUrl}/reProTyped`, "reProTyped");
    await typedCommit(p2.id, `${altUrl}/reProTyped`);
    await sleep(600);
    assert((await getTab(p2.id)).groupId === gid, "typed navigation could not pull it out");
    const marks = (await tabState(p2.id)) || {};
    assert(marks.mismatch == null, "protected groups never even start the clock");
    await ui({ type: "ui:protectGroup", title, on: false });
  });

  await test("re-home: a hand-made group is inviolable", async () => {
    await resetWorld();
    const f1 = await openViaCommit(`${baseUrl}/reFor1`, { active: false });
    const f2 = await openViaCommit(`${altUrl}/reFor2`, { active: false });
    await swEval((ids) => chrome.tabs.group({ tabIds: ids }), [f1.id, f2.id]); // user act, no registry
    await sleep(300);
    const gid = (await getTab(f1.id)).groupId;
    await realNav(f1.id, `${altUrl}/reForTyped`, "reForTyped");
    await typedCommit(f1.id, `${altUrl}/reForTyped`);
    await sleep(600);
    assert((await getTab(f1.id)).groupId === gid, "foreign membership untouched");
  });

  await test("re-home: a struck domain is not joined again", async () => {
    await resetWorld();
    const d1 = await openViaCommit(`${baseUrl}/reStr1`, { active: false });
    const d2 = await openViaCommit(`${baseUrl}/reStr2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(d2.id)).groupId !== -1);
    const siteGid = (await getTab(d2.id)).groupId;
    await swEval(async () => {
      const { strikes = {} } = await chrome.storage.session.get("strikes");
      strikes["group:127.0.0.1"] = { count: 2, lastAt: Date.now() };
      await chrome.storage.session.set({ strikes });
    });
    const v = await openViaCommit(`${altUrl}/reStrLoose`, { active: false });
    await realNav(v.id, `${baseUrl}/reStrTyped`, "reStrTyped");
    await typedCommit(v.id, `${baseUrl}/reStrTyped`);
    await sleep(600);
    assert((await getTab(v.id)).groupId !== siteGid, "the retired key stays retired");
  });

  await test("blanks: an aged blank collapses the instant a new one opens", async () => {
    await resetWorld();
    const b1 = await newBlank({ active: false });
    await sleep(5400); // past the in-flight floor
    const b2 = await newBlank({ active: true });
    await waitFor("old blank closed", async () => (await getTab(b1.id)) === null);
    assert((await getTab(b2.id)) !== null, "the newcomer lives");
    const entries = await archiveEntries();
    assert(
      !entries.some((e) => /newtab|about:blank/.test(e.url)),
      "no archive residue for blanks",
    );
  });

  await test("blanks: the blank you just left dies instantly - no age floor for the human path", async () => {
    await resetWorld();
    // The customer's report verbatim: on a New Tab, open another New Tab -
    // the one you LEFT must die now, not on the next sweep five seconds on.
    const b1 = await newBlank({ active: true });
    await sleep(250); // a breath, well under the in-flight floor
    const b2 = await newBlank({ active: true });
    await waitFor("the abandoned scratch closed instantly", async () => (await getTab(b1.id)) === null, 3000);
    assert((await getTab(b2.id)) !== null, "the newcomer lives");
    // and the chain: another Cmd+T kills the previous one just as fast
    const b3 = await newBlank({ active: true });
    await waitFor("the chain keeps one blank", async () => (await getTab(b2.id)) === null, 3000);
    assert((await getTab(b3.id)) !== null, "the latest survives");
  });

  await test("blanks: a rapid burst of New Tabs converges to one, however late the jobs run", async () => {
    await resetWorld();
    // The field report: Cmd+T hammered fast leaves a pile. Fire the creates
    // CONCURRENTLY so the collapse jobs run long after the focus has moved
    // on - any "who was active a moment ago" snapshot is outrun here; only
    // a flag on the tab itself survives the queue lag.
    const ids = await swEval(async () => {
      const win = (await chrome.windows.getLastFocused()).id;
      const made = await Promise.all(
        Array.from({ length: 6 }, () =>
          chrome.tabs.create({ windowId: win, active: true }),
        ),
      );
      return made.map((t) => t.id);
    });
    await waitFor(
      "the pile collapsed to the survivor",
      async () => {
        let alive = 0;
        for (const id of ids) if (await getTab(id)) alive++;
        return alive === 1;
      },
      6000,
    );
  });

  await test("blanks: a hammering session never trips the breaker into a dead pile", async () => {
    await resetWorld();
    // The field report, round three: hold Cmd+T until well past the shared
    // 25/min close budget. Blank closes must ride their OWN quiet ledger -
    // on the old code close #26 tripped the breaker, PAUSED all automation
    // for ten minutes, and the rest of the pile just sat there.
    const ids = [];
    for (let i = 0; i < 30; i++) {
      const t = await newBlank({ active: true });
      ids.push(t.id);
      await sleep(60);
    }
    await waitFor(
      "the pile converged to one survivor",
      async () => {
        let alive = 0;
        for (const id of ids) if (await getTab(id)) alive++;
        return alive === 1;
      },
      15000,
    );
    const diag = await ui({ type: "ui:diagnostics" });
    assert(
      !diag.pausedUntil || diag.pausedUntil <= Date.now(),
      "thirty blanks never paused the automation",
    );
  });

  await test("blanks: a just-created blank is in flight, not a victim", async () => {
    await resetWorld();
    const b1 = await newBlank({ active: false });
    const b2 = await newBlank({ active: true });
    await sleep(600);
    assert((await getTab(b1.id)) !== null && (await getTab(b2.id)) !== null, "both alive");
  });

  await test("blanks: the tick sweeps aged surplus down to the newest", async () => {
    await resetWorld();
    const b1 = await newBlank({ active: false });
    await sleep(150);
    const b2 = await newBlank({ active: false });
    await sleep(150);
    const b3 = await newBlank({ active: true });
    const future = Date.now() + 10_000;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor("older blanks swept", async () => (await getTab(b1.id)) === null && (await getTab(b2.id)) === null);
    assert((await getTab(b3.id)) !== null, "the newest survives");
  });

  await test("blanks: active and pinned blanks always survive", async () => {
    await resetWorld();
    const b1 = await newBlank({ active: true });
    const bp = await newBlank({ active: false });
    await swEval((id) => chrome.tabs.update(id, { pinned: true }), bp.id);
    await sleep(5400);
    const b2 = await newBlank({ active: false });
    await sleep(600);
    assert((await getTab(b1.id)) !== null, "the active blank lives");
    assert((await getTab(bp.id)) !== null, "the pinned blank lives");
    assert((await getTab(b2.id)) !== null, "the newcomer lives");
  });

  await test("blanks: a grouped blank is the user's decision and survives", async () => {
    await resetWorld();
    const bg = await newBlank({ active: false });
    await swEval((ids) => chrome.tabs.group({ tabIds: ids }), [bg.id]);
    await sleep(5400);
    await newBlank({ active: true });
    await sleep(600);
    assert((await getTab(bg.id)) !== null, "grouped blank untouched");
  });

  await test("blanks: the dedup toggle governs the collapse", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: false });
    const b1 = await newBlank({ active: false });
    await sleep(5400);
    const b2 = await newBlank({ active: true });
    await sleep(600);
    assert((await getTab(b1.id)) !== null && (await getTab(b2.id)) !== null, "collapse is off");
    await ui({ type: "ui:setSetting", key: "dedupAuto", value: true });
  });

  // --- app flows: tabs a SITE opens for itself -------------------------------
  // The customer case: ChatGPT's "branch in new chat" opens a tab the app then
  // moves on. Chrome reports window.open, <a target=_blank> and tabs.create
  // identically ("link" plus an opener id - probed on Chrome for Testing), so
  // the opener's own site is the only signal that separates an application's
  // flow from a duplicate the human opened.
  await test("app flow: a site's own new tab is never an automatic dedup victim", async () => {
    await resetWorld();
    const open1 = await openViaCommit(`${baseUrl}/flow-app`, { active: false });
    const flow = await swEval(
      (u, opener) => chrome.tabs.create({ url: u, openerTabId: opener, active: true }),
      `${baseUrl}/flow-app`,
      open1.id,
    );
    await sleep(1200);
    assert((await getTab(flow.id)) !== null, "the app's flow tab survives");
    assert((await getTab(open1.id)) !== null, "and so does the page that opened it");
    // The explicit command still collects it: automation guesses, the user speaks.
    const swept = await ui({ type: "ui:sweepDupes", scope: "all" });
    assert(swept.closed >= 1, "manual sweep still collapses the pair");
  });

  await test("app flow: a cross-site opener does not shield a duplicate", async () => {
    await resetWorld();
    const first = await openViaCommit(`${baseUrl}/flow-x`, { active: false });
    const opener = await openViaCommit(`${altUrl}/flow-elsewhere`, { active: false });
    const victim = await swEval(
      (u, op) => chrome.tabs.create({ url: u, openerTabId: op, active: true }),
      `${baseUrl}/flow-x`,
      opener.id,
    );
    await waitFor("the duplicate collapsed", async () => (await getTab(victim.id)) === null);
    assert((await getTab(first.id)) !== null, "the original survives");
  });

  await test("app flow: a page-opened blank rides out its flight window, then ages out", async () => {
    await resetWorld();
    // The popup-blocker dance: window.open() fires on the click, the url
    // arrives when the app's request comes back. The tab sits blank, it took
    // focus, and the user is already back in the tab they came from.
    const host = await openViaCommit(`${baseUrl}/flow-host`, { active: true });
    const flight = await swEval(
      (op) => chrome.tabs.create({ openerTabId: op, active: true }),
      host.id,
    );
    await swEval((id) => chrome.tabs.update(id, { active: true }), host.id); // seen and left
    await sleep(600);
    await newBlank({ active: true }); // a collapse trigger: the harshest path
    await sleep(800);
    assert((await getTab(flight.id)) !== null, "the flow in flight is not a scratch tab");
    // Past the flight window it is ordinary litter and the sweep takes it.
    await swEval((n) => globalThis.__ttTick({ now: n }), Date.now() + 40_000);
    await waitFor("aged-out flight blank swept", async () => (await getTab(flight.id)) === null);
  });

  await test("native: one live group per OUR title - the twin is reused, never minted", async () => {
    await resetWorld();
    const x1 = await openViaCommit(`${baseUrl}/twinA1`, { active: false });
    const x2 = await openViaCommit(`${baseUrl}/twinA2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(x2.id)).groupId !== -1);
    const gid = (await getTab(x2.id)).groupId;
    // ownership lost (a restart analog: session gone, signatures persist)
    await swEval(async () => chrome.storage.session.set({ ourGroups: {} }));
    const y1 = await openViaCommit(`${baseUrl}/twinB1`, { active: false });
    const y2 = await openViaCommit(`${baseUrl}/twinB2`, { active: false });
    await waitFor(
      "the live twin was adopted and reused",
      async () => (await getTab(y2.id)).groupId === gid && (await getTab(y1.id)).groupId === gid,
    );
    const groups = await swEval(() => chrome.tabGroups.query({}));
    assert(
      groups.filter((g) => g.id === gid).length === 1 && groups.length === 1,
      `one group, not twins (got ${groups.length})`,
    );
  });

  await test("native: a returning copy with our signature is re-adopted mid-session", async () => {
    await resetWorld();
    const x1 = await openViaCommit(`${baseUrl}/adoptA1`, { active: false });
    const x2 = await openViaCommit(`${baseUrl}/adoptA2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(x2.id)).groupId !== -1);
    const gid = (await getTab(x2.id)).groupId;
    await swEval(async () => chrome.storage.session.set({ ourGroups: {} })); // ownership lost
    // any titled update event on the foreign-but-signed group triggers adoption
    await swEval((g) => chrome.tabGroups.update(g, { collapsed: true }), gid);
    await waitFor("re-adopted", async () => {
      const reg = await swEval(async () => (await chrome.storage.session.get("ourGroups")).ourGroups || {});
      return !!reg[gid];
    });
  });

  await test("native: a disowned group stays the user's forever", async () => {
    await resetWorld();
    const x1 = await openViaCommit(`${baseUrl}/disA1`, { active: false });
    const x2 = await openViaCommit(`${baseUrl}/disA2`, { active: false });
    await waitFor("site group exists", async () => (await getTab(x2.id)).groupId !== -1);
    const gid = (await getTab(x2.id)).groupId;
    await swEval((g) => chrome.tabGroups.update(g, { title: "Mine now" }), gid); // user rename
    await waitFor("disowned", async () => {
      const reg = await swEval(async () => (await chrome.storage.session.get("ourGroups")).ourGroups || {});
      return !reg[gid];
    });
    await swEval((g) => chrome.tabGroups.update(g, { collapsed: true }), gid); // adoption bait
    await sleep(500);
    const reg = await swEval(async () => (await chrome.storage.session.get("ourGroups")).ourGroups || {});
    assert(!reg[gid], "no signature, no adoption: renamed means yours");
  });

  await test("native: a topic and a site that share a label never merge", async () => {
    await resetWorld();
    const t1 = await openViaCommit(`${altUrl}/kindSeed`, { active: false });
    // The topic sits on the exact label site grouping is about to want.
    const topicGid = await fabricateOurGroup([t1.id], {
      title: "Localhost (127.0.0.1)",
      smart: true,
      color: "pink",
    });
    const s1 = await openViaCommit(`${baseUrl}/kindA`, { active: false });
    const s2 = await openViaCommit(`${baseUrl}/kindB`, { active: false });
    await waitFor("site tabs grouped", async () => (await getTab(s2.id)).groupId !== -1);
    const siteGid = (await getTab(s2.id)).groupId;
    assert(siteGid !== topicGid, "site tabs never joined the same-label topic");
    const g = await swEval((id) => chrome.tabGroups.get(id), siteGid);
    assert(
      g.title === "127.0.0.1",
      `the site group fell back to the bare site key (got "${g.title}")`,
    );
  });

  // ------------------------------------------------- the subdomain split
  // One domain group is the right answer until the domain IS the session:
  // past the threshold the family is keyed by host, so console.shop.test
  // gets its own group and the single-tab subdomains stay where they are.
  const titleOf = async (tabId) => {
    const tab = await getTab(tabId);
    if (!tab || tab.groupId === -1 || tab.groupId == null) return null;
    return (await swEval((gid) => chrome.tabGroups.get(gid), tab.groupId)).title;
  };
  const openFamily = (sub, path) => openViaCommit(`${famUrl(sub)}${path}`, { active: false });
  // The background review only runs when something that could change the
  // answer happened - a settings write is exactly such an event.
  const runReview = async (at = Date.now()) => {
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    await swEval((n) => globalThis.__ttTick({ now: n }), at);
    await sleep(400);
  };
  const splitWorld = async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    await ui({ type: "ui:setSetting", key: "subdomainSplitAfter", value: 5 });
    const bare = [];
    for (const n of [1, 2, 3]) bare.push(await openFamily("", `/bare${n}`));
    const console_ = [];
    for (const n of [1, 2, 3]) console_.push(await openFamily("console", `/con${n}`));
    return { bare, console: console_ };
  };

  await test("groups: a crowded domain peels a 2-tab subdomain", async () => {
    const { bare, console: con } = await splitWorld();
    await waitFor("console peeled", async () => (await titleOf(con[2].id)) === "Console (console.shop.test)");
    const conGid = (await getTab(con[2].id)).groupId;
    assert((await getTab(con[0].id)).groupId === conGid, "first console tab pulled out of the domain group");
    assert((await getTab(con[1].id)).groupId === conGid, "second console tab too");
    assert((await titleOf(bare[0].id)) === "Shop (shop.test)", "the domain group keeps its own tabs");
    assert((await getTab(bare[0].id)).groupId !== conGid, "two groups, one family");
    const diag = await ui({ type: "ui:diagnostics" });
    const entry = diag.ourGroups[String(conGid)];
    assert(entry && entry.siteKey === "console.shop.test", "registered by host");
    assert(entry.domain === "shop.test", "family remembered");
  });

  await test("groups: a peel leaves single-tab subdomains in the domain group", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "subdomainSplitAfter", value: 5 });
    const bare = [];
    for (const n of [1, 2, 3]) bare.push(await openFamily("", `/keep${n}`));
    const docs = await openFamily("docs", "/lonely");
    const c1 = await openFamily("console", "/c1");
    const c2 = await openFamily("console", "/c2");
    await waitFor("split", async () => (await titleOf(c2.id)) === "Console (console.shop.test)");
    assert((await getTab(c1.id)).groupId === (await getTab(c2.id)).groupId, "both console tabs together");
    assert(
      (await titleOf(docs.id)) === "Shop (shop.test)",
      `a subdomain of one stays in the domain group (got "${await titleOf(docs.id)}")`,
    );
    assert((await titleOf(bare[2].id)) === "Shop (shop.test)", "so do the domain's own tabs");
  });

  await test("groups: a crowded domain with no 2-tab subdomain stays one group", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "subdomainSplitAfter", value: 5 });
    const tabs = [];
    for (const sub of ["a", "b", "c", "d", "e", "f"]) tabs.push(await openFamily(sub, `/${sub}`));
    await sleep(600);
    const gid = (await getTab(tabs[1].id)).groupId;
    assert(gid !== -1, "the family is grouped");
    for (const t of tabs) {
      assert((await getTab(t.id)).groupId === gid, "one group holds them all");
    }
    assert((await titleOf(tabs[0].id)) === "Shop (shop.test)", "still the domain group");
  });

  await test("groups: a domain at the threshold keeps one group", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "subdomainSplitAfter", value: 5 });
    const tabs = [];
    for (const n of [1, 2, 3]) tabs.push(await openFamily("", `/t${n}`));
    for (const n of [1, 2]) tabs.push(await openFamily("console", `/t${n}`));
    await sleep(600);
    const gid = (await getTab(tabs[0].id)).groupId;
    for (const t of tabs) assert((await getTab(t.id)).groupId === gid, "five tabs, one group");
    assert((await titleOf(tabs[4].id)) === "Shop (shop.test)", "the fifth tab did not trip it");
  });

  await test("groups: the split setting off keeps one domain group", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "subdomainSplitAfter", value: 0 });
    const tabs = [];
    for (const n of [1, 2, 3, 4]) tabs.push(await openFamily("", `/off${n}`));
    for (const n of [1, 2, 3, 4]) tabs.push(await openFamily("console", `/off${n}`));
    await sleep(600);
    const gid = (await getTab(tabs[0].id)).groupId;
    for (const t of tabs) assert((await getTab(t.id)).groupId === gid, "eight tabs, one group");
    await ui({ type: "ui:setSetting", key: "subdomainSplitAfter", value: 5 });
  });

  await test("groups: a shrunk split family merges back after the settle delay", async () => {
    const { bare, console: con } = await splitWorld();
    await waitFor("split", async () => (await titleOf(con[2].id)) === "Console (console.shop.test)");
    await swEval((id) => chrome.tabs.remove(id), con[2].id); // family back to five
    await sleep(300);
    const t0 = Date.now();
    await runReview(t0); // the settle clock starts here, nothing moves yet
    assert(
      (await titleOf(con[0].id)) === "Console (console.shop.test)",
      "one tab closing does not collapse the strip",
    );
    await runReview(t0 + 3 * 60e3); // ...and the merge lands once it has settled
    await waitFor("merged back", async () => (await titleOf(con[0].id)) === "Shop (shop.test)");
    assert(
      (await getTab(con[0].id)).groupId === (await getTab(bare[0].id)).groupId,
      "one family, one group again",
    );
  });

  await test("groups: a family that refills before settling stays split", async () => {
    const { console: con } = await splitWorld();
    await waitFor("split", async () => (await titleOf(con[2].id)) === "Console (console.shop.test)");
    await swEval((id) => chrome.tabs.remove(id), con[2].id);
    await sleep(300);
    const t0 = Date.now();
    await runReview(t0); // settle clock started
    await openFamily("console", "/refill"); // ...and the family is crowded again
    await runReview(t0 + 3 * 60e3);
    assert(
      (await titleOf(con[0].id)) === "Console (console.shop.test)",
      "the merge was cancelled, not merely delayed",
    );
  });

  await test("groups: Organize merges a shrunk split family immediately", async () => {
    const { bare, console: con } = await splitWorld();
    await waitFor("split", async () => (await titleOf(con[2].id)) === "Console (console.shop.test)");
    await swEval((id) => chrome.tabs.remove(id), con[2].id);
    await sleep(300);
    await ui({ type: "ui:organizeNow", scope: "all" });
    await waitFor("merged on the click", async () => (await titleOf(con[0].id)) === "Shop (shop.test)");
    assert(
      (await getTab(con[0].id)).groupId === (await getTab(bare[0].id)).groupId,
      "the user asked for order and got it now",
    );
  });

  await test("groups: a new tab joins its subdomain group while the family is split", async () => {
    const { console: con } = await splitWorld();
    await waitFor("split", async () => (await titleOf(con[2].id)) === "Console (console.shop.test)");
    const conGid = (await getTab(con[0].id)).groupId;
    const fresh = await openFamily("console", "/joiner");
    await waitFor("joined", async () => (await getTab(fresh.id)).groupId === conGid);
    const stranger = await openFamily("mail", "/single");
    await sleep(500);
    assert(
      (await titleOf(stranger.id)) === "Shop (shop.test)",
      "a subdomain without a group of its own still goes home to the family",
    );
  });

  await test("groups: a site group is titled Label (host)", async () => {
    await resetWorld();
    const a = await openFamily("", "/titleA");
    const b = await openFamily("", "/titleB");
    await waitFor("grouped", async () => (await getTab(b.id)).groupId !== -1);
    assert((await titleOf(a.id)) === "Shop (shop.test)", "label and host");
    const l1 = await openViaCommit(`${altUrl}/titleL1`, { active: false });
    const l2 = await openViaCommit(`${altUrl}/titleL2`, { active: false });
    await waitFor("loopback grouped", async () => (await getTab(l2.id)).groupId !== -1);
    assert(
      (await titleOf(l1.id)) === "Localhost",
      `a one-word site is its own label (got "${await titleOf(l1.id)}")`,
    );
  });

  await test("groups: a loopback address is labelled Localhost, not 127", async () => {
    await resetWorld();
    const a = await openViaCommit(`${baseUrl}/loopA`, { active: false });
    const b = await openViaCommit(`${baseUrl}/loopB`, { active: false });
    await waitFor("grouped", async () => (await getTab(b.id)).groupId !== -1);
    assert(
      (await titleOf(a.id)) === "Localhost (127.0.0.1)",
      `the dev server reads as a place (got "${await titleOf(a.id)}")`,
    );
  });

  await test("groups: a legacy site title migrates without losing ownership", async () => {
    await resetWorld();
    const a = await openFamily("", "/legacyA");
    const b = await openFamily("", "/legacyB");
    await sleep(300);
    const gid = await fabricateOurGroup([a.id, b.id], {
      title: "Shop", // what an older version minted
      color: "blue",
      domain: "shop.test",
    });
    await runReview();
    await waitFor("retitled", async () => (await titleOf(a.id)) === "Shop (shop.test)");
    const diag = await ui({ type: "ui:diagnostics" });
    assert(diag.ourGroups[String(gid)], "our own rename never disowns the group");
    const sigs = await swEval(
      async () => (await chrome.storage.local.get("ourGroupSigs")).ourGroupSigs || [],
    );
    assert(
      sigs.some((s) => s.title === "Shop (shop.test)" && s.siteKey === "shop.test"),
      "the ownership proof travelled with the title",
    );
    assert(!sigs.some((s) => s.title === "Shop"), "the old proof is gone, not duplicated");
  });

  await test("groups: a protected site group is left alone by the split", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "subdomainSplitAfter", value: 5 });
    const bare = [];
    for (const n of [1, 2, 3]) bare.push(await openFamily("", `/prot${n}`));
    await waitFor("grouped", async () => (await titleOf(bare[1].id)) === "Shop (shop.test)");
    await ui({ type: "ui:setSetting", key: "protectedGroups", value: ["Shop (shop.test)"] });
    const gid = (await getTab(bare[0].id)).groupId;
    const con = [];
    for (const n of [1, 2, 3]) con.push(await openFamily("console", `/prot${n}`));
    await sleep(700);
    for (const t of con) {
      assert((await getTab(t.id)).groupId === gid, "a locked group keeps every tab it holds");
    }
    await ui({ type: "ui:setSetting", key: "protectedGroups", value: [] });
  });

  await test("groups: a topic group keeps its model-given title", async () => {
    await resetWorld();
    const a = await openFamily("", "/topicA");
    const b = await openFamily("", "/topicB");
    await sleep(300);
    const gid = await fabricateOurGroup([a.id, b.id], { title: "Cats", smart: true, color: "pink" });
    await runReview();
    const g = await swEval((id) => chrome.tabGroups.get(id), gid);
    assert(g.title === "Cats", `the site title format never touches a topic (got "${g.title}")`);
    const diag = await ui({ type: "ui:diagnostics" });
    assert(diag.ourGroups[String(gid)], "and it stays ours");
  });

  await test("groups: a subdomain group survives a restart", async () => {
    const { console: con } = await splitWorld();
    await waitFor("split", async () => (await titleOf(con[2].id)) === "Console (console.shop.test)");
    const conGid = (await getTab(con[0].id)).groupId;
    await swEval(() => globalThis.__ttSimulateReload());
    await waitFor("re-settled", async () => (await ui({ type: "ui:getState" })).settled);
    await forceSettle();
    const diag = await ui({ type: "ui:diagnostics" });
    const entry = diag.ourGroups[String(conGid)];
    assert(entry, "re-adopted after the restart");
    assert(entry.siteKey === "console.shop.test", "on a majority of its own host, not the family");
  });

  await test("groups: a rule group outranks the subdomain split", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "subdomainSplitAfter", value: 5 });
    await ui({
      type: "ui:customGroups:set",
      list: [{ id: "rs1", name: "Console rule", domains: ["console.shop.test"], hint: "", on: true }],
    });
    const bare = [];
    for (const n of [1, 2, 3]) bare.push(await openFamily("", `/rule${n}`));
    const con = [];
    for (const n of [1, 2, 3]) con.push(await openFamily("console", `/rule${n}`));
    await waitFor("rule took them", async () => (await titleOf(con[2].id)) === "Console rule");
    for (const t of con) {
      assert((await titleOf(t.id)) === "Console rule", "a standing order wins every time");
    }
    assert((await titleOf(bare[0].id)) === "Shop (shop.test)", "the rest of the family is untouched");
    await ui({ type: "ui:customGroups:set", list: [] });
  });

  await test("re-home: protection holds for titles longer than the stored cap", async () => {
    await resetWorld();
    const long = "A very long research group title that keeps going on";
    const v = await openViaCommit(`${altUrl}/lpSeed`, { active: false });
    const gid = await fabricateOurGroup([v.id], { title: long, smart: true });
    const r = await ui({ type: "ui:protectGroup", title: long, on: true });
    assert(r.ok, "lock stored");
    // A cross-domain typed jump WOULD release an unprotected topic member
    // (the deterministic new-intent rule) - so a tab that stays proves the
    // lock matched despite the 40-char storage cap.
    await typedCommit(v.id, `${baseUrl}/lpTyped`);
    await sleep(600);
    assert((await getTab(v.id)).groupId === gid, "the lock matched despite the 40-char cap");
    await ui({ type: "ui:protectGroup", title: long, on: false });
  });

  await test("re-home: hopping onward restarts the rest clock", async () => {
    await resetWorld();
    const a1 = await openViaCommit(`${baseUrl}/hopA`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/hopB`, { active: false });
    await waitFor("site group", async () => (await getTab(a2.id)).groupId !== -1);
    await realNav(a2.id, `${altUrl}/hop1`, "hop1"); // foreign landing #1
    await sleep(300);
    const m1 = ((await tabState(a2.id)) || {}).mismatch;
    assert(m1 && m1.domain === "localhost", "clock started on the first landing");
    const fileUrl = `file://${filePagePath}`;
    await realNav(a2.id, fileUrl, "truetabs-e2e-page"); // the chain hops on
    await sleep(300);
    const m2 = ((await tabState(a2.id)) || {}).mismatch;
    assert(m2 && m2.domain !== "localhost", "the mark follows the new landing");
    assert(m2.since >= m1.since, "the clock restarted, never inherited");
  });

  await test("re-home: the timer never wakes the model - only the user's own act may", async () => {
    await resetWorld();
    const a1 = await openViaCommit(`${baseUrl}/tickA`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/tickB`, { active: false });
    await waitFor("site group", async () => (await getTab(a2.id)).groupId !== -1);
    await swEval(() => {
      globalThis.__ttMockAiCalls = 0;
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: () => {
          globalThis.__ttMockAiCalls++;
          return JSON.stringify({ group: null });
        },
      });
    });
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "byok" }); // pairs topic mode
    await realNav(a2.id, `${altUrl}/tickMoved`, "tickMoved");
    await sleep(400);
    const future = Date.now() + 3 * 60_000;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await waitFor("released by the deterministic pass", async () => {
      const t = await getTab(a2.id);
      const anchor = await getTab(a1.id);
      return t && anchor && t.groupId !== anchor.groupId;
    });
    const calls = await swEval(() => globalThis.__ttMockAiCalls);
    assert(calls === 0, `the tick asked the model ${calls} times (must be 0)`);
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
  });

  await test("blanks: manual Sweep honors the grouped-blank line too", async () => {
    await resetWorld();
    const bg = await newBlank({ active: false });
    await swEval((ids) => chrome.tabs.group({ tabIds: ids }), [bg.id]);
    const loose1 = await newBlank({ active: false });
    await sleep(300);
    await ui({ type: "ui:sweepDupes", scope: "all" });
    assert((await getTab(bg.id)) !== null, "the grouped blank survives the manual sweep");
    assert((await getTab(loose1.id)) === null, "the loose surplus blank is swept");
  });

  await test("native: undo after an adopting Organize leaves the pre-existing group whole", async () => {
    await resetWorld();
    const x1 = await openViaCommit(`${baseUrl}/undoA1`, { active: false });
    const x2 = await openViaCommit(`${baseUrl}/undoA2`, { active: false });
    await waitFor("site group", async () => (await getTab(x2.id)).groupId !== -1);
    const gid = (await getTab(x2.id)).groupId;
    await swEval(async () => chrome.storage.session.set({ ourGroups: {} })); // restart analog
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const y1 = await openViaCommit(`${baseUrl}/undoB1`, { active: false });
    const y2 = await openViaCommit(`${baseUrl}/undoB2`, { active: false });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
    await ui({ type: "ui:organizeNow", scope: "all" });
    await waitFor(
      "organize adopted the twin and joined the strays",
      async () => (await getTab(y2.id)).groupId === gid,
    );
    await ui({ type: "ui:undoOrganize" });
    await sleep(600);
    for (const t of [x1, x2, y1, y2]) {
      assert(
        (await getTab(t.id)).groupId === gid,
        "undo dissolved nothing: the adopted group was never 'created'",
      );
    }
  });

  await test("family: locked tabs reserve the front zone and the engine never touches them", async () => {
    await resetWorld();
    const L = await openViaCommit(`${baseUrl}/famLock`, { active: false });
    await swEval((id) => chrome.tabs.move(id, { index: 0 }), L.id); // TruePin put it up front
    await swEval((ids) => globalThis.__ttFamilySet(ids), [L.id]);
    await ui({ type: "ui:setSetting", key: "groupsOnTop", value: true });
    const g1 = await openViaCommit(`${altUrl}/famG1`, { active: false });
    const g2 = await openViaCommit(`${altUrl}/famG2`, { active: false });
    await waitFor("grouped", async () => (await getTab(g2.id)).groupId !== -1);
    // getTab projects no index - read it the way every other layout test does.
    // Offset-aware: any pinned tabs sit before the zone by platform rule, so
    // the contract under test is [pinned][locked][groups], not absolute 0/1.
    const tabIndex = (id) => swEval((tid) => chrome.tabs.get(tid).then((t) => t.index), id);
    const pinnedNow = () =>
      swEval(async () => (await chrome.tabs.query({ pinned: true })).length);
    await waitFor(
      "the locked tab holds the zone with the block packed after it",
      async () => {
        const l = await getTab(L.id);
        const off = await pinnedNow();
        const gFirst = Math.min(await tabIndex(g1.id), await tabIndex(g2.id));
        return (await tabIndex(L.id)) === off && l.groupId === -1 && gFirst === off + 1;
      },
    );
    await ui({ type: "ui:setSetting", key: "groupsOnTop", value: false });
    await swEval(() => globalThis.__ttFamilySet([]));
  });

  await test("family: a locked tab is no dedup victim and never archives", async () => {
    await resetWorld();
    const L = await openViaCommit(`${baseUrl}/famKeep`, { active: false });
    await swEval((ids) => globalThis.__ttFamilySet(ids), [L.id]);
    // the directed merge would normally eat the stale copy - the zone shields it
    const T = await openViaCommit(`${altUrl}/famT`, { active: false });
    await realNav(T.id, `${baseUrl}/famKeep`, "famKeep");
    await typedCommit(T.id, `${baseUrl}/famKeep`);
    await sleep(600);
    assert((await getTab(L.id)) !== null, "the locked copy was not merged away");
    // and the stale sweep skips it
    const future = Date.now() + 25 * 3600e3;
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await sleep(400);
    assert((await getTab(L.id)) !== null, "the locked tab never archives");
    await swEval(() => globalThis.__ttFamilySet([]));
  });

  await test("family: the router obeys the allowlist and grouping skips the zone", async () => {
    await resetWorld();
    const L = await openViaCommit(`${baseUrl}/famZone`, { active: false });
    const ok = await swEval(
      (id) =>
        globalThis.__ttFamilyExternal(
          { v: 1, type: "family:lockedFront:changed", mode: "always", tabIds: [id] },
          "fkgkfmhkdgpeopigpbgohoblocpjakcf",
        ),
      L.id,
    );
    assert(ok === true, "the sibling's broadcast is routed");
    await waitFor("zone applied", async () =>
      (await swEval(() => globalThis.__ttFamilyState())).includes(L.id),
    );
    const alien = await swEval(() =>
      globalThis.__ttFamilyExternal(
        { v: 1, type: "family:lockedFront:changed", mode: "always", tabIds: [] },
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    );
    assert(alien === false, "strangers get silence");
    const wrongType = await swEval(() =>
      globalThis.__ttFamilyExternal({ v: 1, type: "ui:getState" }, "fkgkfmhkdgpeopigpbgohoblocpjakcf"),
    );
    assert(wrongType === false, "alien types are not routed");
    // a same-domain peer commits: the locked tab can never seed a site group
    const P = await openViaCommit(`${baseUrl}/famZonePeer`, { active: false });
    await sleep(700);
    assert(
      (await getTab(L.id)).groupId === -1 && (await getTab(P.id)).groupId === -1,
      "the locked tab never seeds a site group",
    );
    await swEval(() => globalThis.__ttFamilySet([]));
  });

  await test("platform: a newer version's keys survive this version's writes", async () => {
    await resetWorld();
    await swEval(() =>
      chrome.storage.sync.set({ settings: { dedupScope: "all", futureKnob: "keep-me" } }),
    );
    await ui({ type: "ui:setSetting", key: "archiveNotify", value: false });
    const raw = await swEval(async () => (await chrome.storage.sync.get("settings")).settings);
    assert(raw.futureKnob === "keep-me", "the unknown key survived the write");
    assert(raw.archiveNotify === false && raw.dedupScope === "all", "known keys applied and kept");
    await ui({ type: "ui:setSetting", key: "archiveNotify", value: true });
  });

  await test("platform: the export carries the key only behind the explicit toggle", async () => {
    await resetWorld();
    await swEval(() => chrome.storage.local.set({ byokKey: "sk-test-secret" }));
    const plain = await ui({ type: "ui:exportData" });
    assert(plain.format === "truetabs-settings" && plain.schema === 1, "export envelope");
    assert(!("byokKey" in plain), "no key without the toggle");
    const withKey = await ui({ type: "ui:exportData", includeKey: true });
    assert(withKey.byokKey === "sk-test-secret", "the toggle includes the key");
    await swEval(() => chrome.storage.local.remove("byokKey"));
  });

  await test("platform: export-import round trip, key behind a second confirmation", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "dedupScope", value: "all" });
    await ui({
      type: "ui:customGroups:set",
      list: [{ id: "rt", name: "Video", domains: ["localhost"], hint: "clips", on: true }],
    });
    const exported = await ui({ type: "ui:exportData" });
    await swEval(() => chrome.storage.sync.remove(["settings", "customGroups"]));
    const noKey = await ui({ type: "ui:importData", payload: { ...exported, byokKey: "sk-import" } });
    assert(noKey.ok && !noKey.keyImported, "without the confirmation the key stays out");
    let localKey = await swEval(async () => (await chrome.storage.local.get("byokKey")).byokKey);
    assert(!localKey, "key not written");
    const withKey = await ui({
      type: "ui:importData",
      payload: { ...exported, byokKey: "sk-import" },
      withKey: true,
    });
    assert(withKey.ok && withKey.keyImported, "the confirmed import carries the key");
    localKey = await swEval(async () => (await chrome.storage.local.get("byokKey")).byokKey);
    assert(localKey === "sk-import", "key written on the double opt-in");
    const after = await ui({ type: "ui:getState" });
    assert(after.settings.dedupScope === "all", "settings restored");
    const rules = await swEval(async () => (await chrome.storage.sync.get("customGroups")).customGroups);
    assert(rules.length === 1 && rules[0].name === "Video", "rules restored");
    await swEval(() => chrome.storage.local.remove("byokKey"));
    await ui({ type: "ui:setSetting", key: "dedupScope", value: "window" });
    await ui({ type: "ui:customGroups:set", list: [] });
  });

  await test("platform: the import rejects foreign files and oversized rules readably", async () => {
    const foreign = await ui({ type: "ui:importData", payload: { format: "not-ours" } });
    assert(foreign.ok === false && foreign.error === "format", "foreign file named");
    const fat = {
      format: "truetabs-settings",
      schema: 1,
      settings: {},
      customGroups: Array.from({ length: 10 }, (_, i) => ({
        id: `f${i}`,
        name: `Group number ${i} with the longest legal name!!`,
        domains: Array.from({ length: 12 }, (_, d) => `sub${d}.a-quite-long-domain-name-${i}.example.com`),
        hint: "h".repeat(140),
        on: true,
      })),
    };
    const big = await ui({ type: "ui:importData", payload: fat });
    assert(big.ok === false && big.error === "tooBig", "the sync quota guard holds on import");
  });

  await test("platform: a deferred update applies only at a quiet moment", async () => {
    await resetWorld();
    assert((await swEval(() => globalThis.__ttTryApplyUpdate(true))) === "none", "no pending, no action");
    await swEval(() => chrome.storage.session.set({ updatePending: "9.9.9", smartRunning: Date.now() }));
    assert(
      (await swEval(() => globalThis.__ttTryApplyUpdate(true))) === "blocked:smart",
      "an AI run blocks the apply",
    );
    await swEval(() => chrome.storage.session.remove("smartRunning"));
    assert(
      (await swEval(() => globalThis.__ttTryApplyUpdate(true))) === "applied",
      "the quiet moment applies (dry run)",
    );
    await swEval(() => chrome.storage.session.remove("updatePending"));
  });

  await test("platform: settings, rules and archive survive a worker reload byte-identical", async () => {
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "archiveTtl", value: "90d" });
    await ui({
      type: "ui:customGroups:set",
      list: [{ id: "sv", name: "Docs", domains: ["localhost"], hint: "", on: true }],
    });
    await swEval(() =>
      globalThis.__ttSeedArchive([
        { url: "https://example.com/kept", title: "Kept", archivedAt: Date.now(), reason: "auto" },
      ]),
    );
    const before = await swEval(async () => ({
      sync: await chrome.storage.sync.get(null),
      archive: (await chrome.storage.local.get("archive")).archive,
    }));
    await swEval(() => globalThis.__ttSimulateReload());
    await forceSettle();
    const after = await swEval(async () => ({
      sync: await chrome.storage.sync.get(null),
      archive: (await chrome.storage.local.get("archive")).archive,
    }));
    assert(
      JSON.stringify(after.sync.settings) === JSON.stringify(before.sync.settings) &&
        JSON.stringify(after.sync.customGroups) === JSON.stringify(before.sync.customGroups) &&
        JSON.stringify(after.archive) === JSON.stringify(before.archive),
      "durable state is byte-identical across the reload",
    );
    await ui({ type: "ui:setSetting", key: "archiveTtl", value: "30d" });
    await ui({ type: "ui:customGroups:set", list: [] });
  });

  const bmkEnable = async () => {
    await swEval(() => globalThis.__ttBmkInstallMock());
    await ui({ type: "ui:setSetting", key: "bookmarkGroups", value: true });
  };
  const bmkDisable = async () => {
    await ui({ type: "ui:setSetting", key: "bookmarkGroups", value: false });
    await swEval(() => globalThis.__ttBmkClearMock());
  };
  const bmkDump = () => swEval(() => globalThis.__ttBmkDump());

  await test("bookmarks: saving a group writes its folder, in tab order, and adopts the kind", async () => {
    await resetWorld();
    await bmkEnable();
    const a1 = await openViaCommit(`${baseUrl}/bmkA1`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/bmkA2`, { active: false });
    await waitFor("grouped", async () => (await getTab(a2.id)).groupId !== -1);
    const gid = (await getTab(a2.id)).groupId;
    const saved = await ui({ type: "ui:bmk:save", gid });
    assert(saved.ok && saved.saved === 2, `folder written (${JSON.stringify(saved)})`);
    const listed = await ui({ type: "ui:bmk:list" });
    assert(listed.on && listed.folders.length === 1 && listed.folders[0].count === 2, "folder listed");
    const reg = await swEval(async () => (await chrome.storage.session.get("ourGroups")).ourGroups || {});
    assert(reg[gid] && reg[gid].bookmark === true, "the group now carries the bookmark kind");
    const urls = (await bmkDump()).filter((n) => n.url).map((n) => n.url);
    assert(urls.length === 2 && urls[0].includes("bmkA") && urls[1].includes("bmkA"), "both pages stored");
    await bmkDisable();
  });

  await test("bookmarks: open adopts the live copy, recreates the missing, reuses the live twin", async () => {
    await resetWorld();
    await bmkEnable();
    const a1 = await openViaCommit(`${baseUrl}/bmkO1`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/bmkO2`, { active: false });
    await waitFor("grouped", async () => (await getTab(a2.id)).groupId !== -1);
    const gid = (await getTab(a2.id)).groupId;
    const name = (await swEval((g) => chrome.tabGroups.get(g), gid)).title;
    await ui({ type: "ui:bmk:save", gid });
    await swEval((id) => chrome.tabs.remove(id), a2.id); // the working set shrinks
    await sleep(400);
    assert((await bmkDump()).filter((n) => n.url).length === 2, "closing a tab left the folder whole");
    const winId = (await getTab(a1.id)).windowId;
    const opened = await ui({ type: "ui:bmk:open", name, windowId: winId });
    assert(opened.ok && opened.gid === gid, "the live twin was reused, not twinned");
    assert(opened.adopted >= 1 && opened.created === 1, `adopt+create split (${JSON.stringify(opened)})`);
    await waitFor("both members back", async () => {
      const tabs = await swEval((g) => chrome.tabs.query({ groupId: g }), gid);
      return tabs.length === 2;
    });
    await bmkDisable();
  });

  await test("bookmarks: automation never writes - the store is byte-identical after dedup, archive, dissolve", async () => {
    await resetWorld();
    await bmkEnable();
    const a1 = await openViaCommit(`${baseUrl}/bmkAuto1`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/bmkAuto2`, { active: false });
    await waitFor("grouped", async () => (await getTab(a2.id)).groupId !== -1);
    const gid = (await getTab(a2.id)).groupId;
    await ui({ type: "ui:bmk:save", gid });
    const winId = (await getTab(a1.id)).windowId;
    const before = JSON.stringify(await bmkDump());
    const dup = await openViaCommit(`${baseUrl}/bmkAuto1`, { active: false }); // auto-dedup food
    await sleep(500);
    const future = Date.now() + 25 * 3600e3; // stale archive food (archives a1/a2 too)
    await swEval((n) => globalThis.__ttTick({ now: n }), future);
    await sleep(400);
    await ui({ type: "ui:groupsUngroupAll", windowId: winId });
    await sleep(300);
    assert(JSON.stringify(await bmkDump()) === before, "no automatic path holds a bookmark pen");
    await bmkDisable();
  });

  await test("bookmarks: the toggle off means silence - no reads, no root, readable refusals", async () => {
    await resetWorld();
    await swEval(() => globalThis.__ttBmkInstallMock()); // store exists, feature OFF
    const listed = await ui({ type: "ui:bmk:list" });
    assert(listed.on === false && listed.folders.length === 0, "list reports off");
    const saved = await ui({ type: "ui:bmk:save", gid: 1 });
    assert(saved.ok === false && saved.error === "off", "save refuses readably");
    assert((await bmkDump()).length === 0, "no root folder was ever created");
    await swEval(() => globalThis.__ttBmkClearMock());
  });

  await test("bookmarks: the divergence dot follows the drift", async () => {
    await resetWorld();
    await bmkEnable();
    const a1 = await openViaCommit(`${baseUrl}/bmkD1`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/bmkD2`, { active: false });
    await waitFor("grouped", async () => (await getTab(a2.id)).groupId !== -1);
    const gid = (await getTab(a2.id)).groupId;
    await ui({ type: "ui:bmk:save", gid });
    let st = await ui({ type: "ui:getState" });
    let row = st.groups.find((g) => g.id === gid);
    assert(row && row.bookmark && row.diverged === false, "fresh save: no drift");
    await swEval((id) => chrome.tabs.remove(id), a2.id);
    await sleep(400);
    st = await ui({ type: "ui:getState" });
    row = st.groups.find((g) => g.id === gid);
    assert(row && row.diverged === true, "a closed member reads as drift");
    await bmkDisable();
  });

  await test("bookmarks: the cap opens the first thirty and says what it cut", async () => {
    await resetWorld();
    await bmkEnable();
    await swEval(async (base) => {
      const api = globalThis.__ttBmkMock;
      const root = await api.create({ parentId: "2", title: "TrueTabs" });
      const folder = await api.create({ parentId: root.id, title: "Big" });
      for (let i = 0; i < 35; i++) {
        await api.create({ parentId: folder.id, title: `p${i}`, url: `${base}/big${i}` });
      }
    }, baseUrl);
    const winId = (await swEval(() => chrome.windows.getLastFocused())).id;
    const opened = await ui({ type: "ui:bmk:open", name: "Big", windowId: winId });
    assert(opened.ok && opened.cut === 5, `five over the cap named (${JSON.stringify(opened)})`);
    const members = await swEval((g) => chrome.tabs.query({ groupId: g }), opened.gid);
    assert(members.length === 30, `thirty opened (${members.length})`);
    await bmkDisable();
  });

  await test("bookmarks: smart re-shuffle never rebuilds a definition", async () => {
    await resetWorld();
    await bmkEnable();
    const a1 = await openViaCommit(`${baseUrl}/bmkS1`, { active: false });
    const a2 = await openViaCommit(`${baseUrl}/bmkS2`, { active: false });
    await waitFor("grouped", async () => (await getTab(a2.id)).groupId !== -1);
    const gid = (await getTab(a2.id)).groupId;
    await ui({ type: "ui:bmk:save", gid });
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: () => JSON.stringify({ groups: [{ name: "Stolen", tabIndices: [0, 1] }] }),
      }),
    );
    await ui({ type: "ui:smartOrganize", scope: "all" });
    await sleep(600);
    assert(
      (await getTab(a1.id)).groupId === gid && (await getTab(a2.id)).groupId === gid,
      "definition members stayed put",
    );
    await swEval(() => globalThis.__ttSetMockAi(null));
    await bmkDisable();
  });

  await test("platform: a call's mini window is no tab strip - not counted, not merged", async () => {
    await resetWorld();
    const current = (await queryTabs({ active: true }))[0].windowId;
    await openViaCommit(`${baseUrl}/pipHost`, { windowId: current, active: true });
    const page = await waitFor("pip host page", async () =>
      (await browser.pages()).find((p) => p.url().includes("/pipHost")),
    );
    const before = (await ui({ type: "ui:getState" })).counts;
    await page.bringToFront();
    await page.click("body"); // requestWindow needs the gesture
    const opened = await waitFor("mini window opens", async () =>
      page.evaluate(() => (window.__pipOk ? "ok" : window.__pipErr || null)),
    );
    assert(opened === "ok", `the mini window opened (${opened})`);
    const wins = await swEval(() =>
      chrome.windows.getAll({ populate: true }).then((all) =>
        all.map((w) => ({
          id: w.id,
          type: w.type,
          alwaysOnTop: w.alwaysOnTop,
          tabs: (w.tabs || []).map((t) => t.id),
        })),
      ),
    );
    const pip = wins.find((w) => w.alwaysOnTop);
    // The platform quirk this guard exists for, asserted rather than
    // remembered: Chrome files the overlay under type "normal" and gives it a
    // real tab. When that changes, this line is where we find out.
    assert(pip, "the mini window is visible to the windows API");
    assert(pip.type === "normal", `Chrome still calls it "normal" (got ${pip.type})`);
    assert(pip.tabs.length === 1, "and still puts a tab inside it");

    const after = (await ui({ type: "ui:getState" })).counts;
    assert(
      after.windows === before.windows,
      `the popup counts strips, not overlays (${before.windows} -> ${after.windows})`,
    );
    assert(
      after.tabs === before.tabs,
      `the overlay's tab is in no pool (${before.tabs} -> ${after.tabs})`,
    );

    // Merge windows used to rip the tab out of the overlay - which closes the
    // user's floating call window and buries its document as an about:blank
    // tab in the strip. Nothing of the overlay may move.
    const merged = await ui({ type: "ui:mergeWindows", targetWindowId: current });
    await sleep(600);
    const stillThere = await swEval(
      (id) =>
        new Promise((r) =>
          chrome.windows.get(id, { populate: true }, (w) => {
            void chrome.runtime.lastError;
            r(w ? { tabs: (w.tabs || []).map((t) => t.id) } : null);
          }),
        ),
      pip.id,
    );
    assert(stillThere, "the mini window survived Merge windows");
    assert(stillThere.tabs.length === 1, "with its tab still in it");
    assert(
      !merged.windowsEmptied,
      `an overlay is not an emptied window (reported ${merged.windowsEmptied})`,
    );
    await page.evaluate(() => documentPictureInPicture.window?.close());
    await sleep(300);
  });

  await test("platform: one predicate owns the tab-strip judgment", async () => {
    // The v1.20.3 bug was possible because "is this window ours to manage"
    // was hand-written in a dozen places, each free to miss a case - and all
    // twelve missed the overlay. Keep the judgment in one function: a new
    // copy of it anywhere is the drift that regressed us, not a detail.
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
    const lines = src.split("\n");
    const copies = lines
      .map((line, i) => ({ line, no: i + 1 }))
      .filter((l) => /\btype\s*[!=]==\s*"normal"/.test(l.line));
    assert(copies.length === 1, `one judgment, not ${copies.length}: ${copies.map((c) => c.no)}`);
    const predicateAt = lines.findIndex((l) => l.includes("function canHostTabs")) + 1;
    assert(
      predicateAt > 0 && copies[0].no - predicateAt <= 3,
      `the judgment lives inside canHostTabs (line ${copies[0].no}, predicate at ${predicateAt})`,
    );
    assert(
      /alwaysOnTop/.test(lines[copies[0].no - 1]),
      "and it weighs alwaysOnTop - type alone cannot tell an overlay from a strip",
    );
  });

  // --- 1.20.4: one topic label, one group ---------------------------------------

  await test("smart: a case-drifted topic name lands in the group it already made", async () => {
    // The model names the same topic "YouTube" one run and "Youtube" the
    // next. The twin guard compared raw strings, so the second answer read
    // as a brand new topic and minted a second chip beside the first.
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const mockNaming = (name, marker) =>
      swEval(
        (n, m) =>
          globalThis.__ttSetMockAi({
            availability: "available",
            respond: (prompt) => {
              const idx = prompt
                .split("\n")
                .filter((line) => /^\d+\. /.test(line))
                .filter((line) => line.includes(m))
                .map((line) => parseInt(line, 10));
              return JSON.stringify({ groups: [{ name: n, tabIndices: idx }] });
            },
          }),
        name,
        marker,
      );
    const a1 = await createTab({ url: `${baseUrl}/caseTubeA1` });
    const a2 = await createTab({ url: `${altUrl}/caseTubeA2` });
    await sleep(400);
    await mockNaming("YouTube", "caseTubeA");
    await ui({ type: "ui:smartOrganize", scope: "all" });
    const gid = (await getTab(a1.id)).groupId;
    assert(gid !== -1, "the topic group exists");
    // restart analog: the registry lives in storage.session, the strip does not
    await swEval(async () => chrome.storage.session.set({ ourGroups: {} }));
    const b1 = await createTab({ url: `${baseUrl}/caseTubeB1` });
    const b2 = await createTab({ url: `${altUrl}/caseTubeB2` });
    await sleep(400);
    await mockNaming("youtube", "caseTubeB");
    await ui({ type: "ui:smartOrganize", scope: "all" });
    const groups = await swEval(() => chrome.tabGroups.query({}));
    const tubes = groups.filter((g) => (g.title || "").toLowerCase() === "youtube");
    assert(tubes.length === 1, `one YouTube group, not ${tubes.length}`);
    assert(tubes[0].id === gid, "and it is the original, reused");
    for (const t of [b1, b2]) {
      assert((await getTab(t.id)).groupId === gid, "the second run joined it");
    }
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("smart: a topic never mints onto a label already worn in the window", async () => {
    // Ownership gone AND the signature gone (the group was disowned, or its
    // proof died with a same-named sibling): the group is foreign now. The
    // engine may not fill it - and it may not put a second chip carrying the
    // same word beside it either. The tabs bounce to the catch-all.
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const mockNaming = (marker) =>
      swEval(
        (m) =>
          globalThis.__ttSetMockAi({
            availability: "available",
            respond: (prompt) => {
              const idx = prompt
                .split("\n")
                .filter((line) => /^\d+\. /.test(line))
                .filter((line) => line.includes(m))
                .map((line) => parseInt(line, 10));
              return JSON.stringify({ groups: [{ name: "Netcup", tabIndices: idx }] });
            },
          }),
        marker,
      );
    const a1 = await createTab({ url: `${baseUrl}/netcupA1` });
    const a2 = await createTab({ url: `${altUrl}/netcupA2` });
    await sleep(400);
    await mockNaming("netcupA");
    await ui({ type: "ui:smartOrganize", scope: "all" });
    const gid = (await getTab(a1.id)).groupId;
    assert(gid !== -1, "the topic group exists");
    await swEval(async () => {
      await chrome.storage.session.set({ ourGroups: {} });
      await chrome.storage.local.remove("ourGroupSigs");
    });
    const b1 = await createTab({ url: `${baseUrl}/netcupB1` });
    const b2 = await createTab({ url: `${altUrl}/netcupB2` });
    await sleep(400);
    await mockNaming("netcupB");
    await ui({ type: "ui:smartOrganize", scope: "all" });
    const groups = await swEval(() => chrome.tabGroups.query({}));
    const named = groups.filter((g) => (g.title || "").toLowerCase() === "netcup");
    assert(named.length === 1, `one Netcup group, not ${named.length}`);
    assert(named[0].id === gid, "and the survivor is the one that was already there");
    for (const t of [b1, b2]) {
      assert((await getTab(t.id)).groupId !== gid, "a foreign group is never filled");
    }
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("smart: the prompt reads the strip - live topics offered, foreign labels forbidden", async () => {
    // The registry is empty after every browser start; the groups it
    // described are still on screen. A prompt built from the registry alone
    // hides them, and the model reinvents the same topic under a synonym.
    await resetWorld();
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "builtin" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "off" });
    const s1 = await createTab({ url: `${baseUrl}/promptSeed1` });
    const s2 = await createTab({ url: `${altUrl}/promptSeed2` });
    await sleep(400);
    await swEval(() =>
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          const idx = prompt
            .split("\n")
            .filter((line) => /^\d+\. /.test(line))
            .filter((line) => line.includes("promptSeed"))
            .map((line) => parseInt(line, 10));
          return JSON.stringify({ groups: [{ name: "Kittens", tabIndices: idx }] });
        },
      }),
    );
    await ui({ type: "ui:smartOrganize", scope: "all" });
    assert((await getTab(s1.id)).groupId !== -1, "the seed topic exists");
    // a group the engine may not touch, wearing a word of its own
    const f1 = await openViaCommit(`${baseUrl}/promptForeign1`, { active: false });
    const f2 = await openViaCommit(`${baseUrl}/promptForeign2`, { active: false });
    const foreignGid = await swEval((ids) => chrome.tabs.group({ tabIds: ids }), [f1.id, f2.id]);
    await swEval(
      (gid) => chrome.tabGroups.update(gid, { title: "Ledger", color: "blue" }),
      foreignGid,
    );
    // restart analog: ownership of the seed lives only in the signature now
    await swEval(async () => chrome.storage.session.set({ ourGroups: {} }));
    await swEval(() => {
      globalThis.__ttPrompts = [];
      globalThis.__ttSetMockAi({
        availability: "available",
        respond: (prompt) => {
          globalThis.__ttPrompts.push(prompt);
          return JSON.stringify({ groups: [] });
        },
      });
    });
    const n1 = await createTab({ url: `${baseUrl}/promptNew1` });
    const n2 = await createTab({ url: `${altUrl}/promptNew2` });
    await sleep(400);
    await ui({ type: "ui:smartOrganize", scope: "all" });
    const prompts = await swEval(() => globalThis.__ttPrompts || []);
    assert(prompts.length > 0, "the model was asked");
    const first = prompts[0];
    assert(/REUSE these names[\s\S]*- Kittens/.test(first), "the live topic is offered for reuse");
    assert(/do NOT answer with these names[\s\S]*- Ledger/.test(first), "the foreign label is off");
    await swEval(() => globalThis.__ttSetMockAi(null));
    await ui({ type: "ui:setSetting", key: "smartEngine", value: "off" });
    await ui({ type: "ui:setSetting", key: "autoGroup", value: "site" });
  });

  await test("smart: one key owns the question 'is this group label already taken'", async () => {
    // The twin guard existed since 1.15.0 and still shipped duplicates,
    // because "same label" was written out by hand in each place that asked:
    // raw === here, .toLowerCase() there. Every comparison of a LIVE group's
    // title runs through labelKey - a second spelling of that judgment is the
    // drift that put three "Other" chips in one strip, not a detail.
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");
    const lines = src.split("\n");
    const raw = lines
      .map((line, i) => ({ line, no: i + 1 }))
      // a live group object read back from chrome.tabGroups, compared by title
      .filter((l) => /\b(?:g|group)\.title\b/.test(l.line))
      .filter((l) => /[=!]==/.test(l.line))
      .filter((l) => !/labelKey\(/.test(l.line))
      // the disown check is deliberately exact: a rename IS a claim
      .filter((l) => !/group\.title !== ours\.title/.test(l.line));
    assert(raw.length === 0, `every live-title comparison runs through labelKey: ${raw.map((r) => r.no)}`);
    assert(
      /const labelKey = \(title\) =>[\s\S]{0,160}toLowerCase\(\)/.test(src),
      "and labelKey folds case - the model does not spell a topic the same way twice",
    );
  });

  await test("groups: a disowned group never takes a living sibling's ownership proof", async () => {
    // One signature (title+color) can be the proof for SEVERAL live groups -
    // the same site or topic in two windows. Dropping it when one of them is
    // claimed by the user disowned the others: after the next restart they
    // read as foreign, and the run that should have reused them twinned them.
    await resetWorld();
    // The catch-all would swallow the fixture before the site groups form.
    await ui({ type: "ui:setSetting", key: "otherGroup", value: false });
    // A second window steals the "current window" default, so every tab here
    // names its window explicitly.
    const w1 = (await createTab({ url: "about:blank", active: false })).windowId;
    const w = await swEval(
      (u) => new Promise((r) => chrome.windows.create({ url: u }, (win) => r(win.id))),
      `${baseUrl}/sigKeepSeed`,
    );
    await sleep(600);
    const a1 = await openViaCommit(`${baseUrl}/sigKeepA1`, { windowId: w1, active: false });
    const a2 = await openViaCommit(`${baseUrl}/sigKeepA2`, { windowId: w1, active: false });
    await waitFor("group in the first window", async () => (await getTab(a2.id)).groupId !== -1);
    const keepGid = (await getTab(a2.id)).groupId;
    const b1 = await openViaCommit(`${baseUrl}/sigKeepB1`, { windowId: w, active: false });
    const b2 = await openViaCommit(`${baseUrl}/sigKeepB2`, { windowId: w, active: false });
    await waitFor("group in the second window", async () => (await getTab(b2.id)).groupId !== -1);
    const twinGid = (await getTab(b2.id)).groupId;
    assert(twinGid !== keepGid, "two separate groups, same title and colour");
    const allGroups = await swEval(() => chrome.tabGroups.query({}));
    const survivor = allGroups.find((g) => g.id === keepGid);
    assert(survivor, `the first window's group is still live (have ${JSON.stringify(allGroups)})`);
    // the user claims the second window's copy: that one is disowned forever
    await swEval((gid) => chrome.tabGroups.update(gid, { title: "MINE" }), twinGid);
    await sleep(500);
    const sigs = await swEval(
      async () => (await chrome.storage.local.get("ourGroupSigs")).ourGroupSigs || [],
    );
    assert(
      sigs.some((s) => s.title === survivor.title && s.color === survivor.color),
      `the survivor keeps its signature (got ${JSON.stringify(sigs.map((s) => s.title))})`,
    );
    // and the proof still works: ownership wiped, the group is re-adopted and
    // reused rather than twinned
    await swEval(async () => chrome.storage.session.set({ ourGroups: {} }));
    const a3 = await openViaCommit(`${baseUrl}/sigKeepA3`, { windowId: w1, active: false });
    const a4 = await openViaCommit(`${baseUrl}/sigKeepA4`, { windowId: w1, active: false });
    await waitFor(
      "the survivor was re-adopted",
      async () =>
        (await getTab(a3.id)).groupId === keepGid && (await getTab(a4.id)).groupId === keepGid,
    );
    const named = (await swEval(() => chrome.tabGroups.query({}))).filter(
      (g) => g.title === survivor.title,
    );
    assert(named.length === 1, `one group for that title, not ${named.length}`);
    await swEval((id) => new Promise((r) => chrome.windows.remove(id, () => r())), w);
    await ui({ type: "ui:setSetting", key: "otherGroup", value: true });
  });

  await test("host access: the manifest can never ask for an arbitrary site", async () => {
    // The privacy promise is structural, not behavioural: what the extension
    // MAY request is the manifest's ceiling. A broad pair here would read as
    // <all_urls> to a reviewer and make "no network by default" a matter of
    // trust rather than of construction.
    const manifest = await swEval(() => chrome.runtime.getManifest());
    const askable = manifest.optional_host_permissions || [];
    assert(!manifest.host_permissions, "no host access is granted at install");
    const broad = askable.filter((p) => /^\*|:\/\/\*\/|^https?:\/\/\*\/\*$/.test(p));
    assert(!broad.length, `no wildcard-host ask: ${broad.join(", ")}`);
    const allowed = [
      "https://api.openai.com/*",
      "https://generativelanguage.googleapis.com/*",
      "https://api.x.ai/*",
      "http://localhost/*",
      "https://localhost/*",
      "http://127.0.0.1/*",
      "https://127.0.0.1/*",
    ];
    const extra = askable.filter((p) => !allowed.includes(p));
    assert(!extra.length, `only the three providers and loopback are askable: ${extra.join(", ")}`);
  });

  await test("store limits: every localized description fits the manifest ceiling", async () => {
    // Chrome loads an over-long description without a word (verified), so this
    // can only be caught here: the 132-char cap is the STORE's, and the French
    // string was 136 - it would have been found by a rejected upload.
    const { readFileSync, readdirSync } = await import("node:fs");
    const dir = new URL("../extension/_locales/", import.meta.url);
    const over = [];
    for (const loc of readdirSync(dir)) {
      const msg = JSON.parse(readFileSync(new URL(`${loc}/messages.json`, dir), "utf8"));
      const desc = msg.appDesc && msg.appDesc.message;
      assert(desc, `${loc} has an appDesc`);
      if (desc.length > 132) over.push(`${loc}=${desc.length}`);
    }
    assert(!over.length, `descriptions over the 132-char store limit: ${over.join(", ")}`);
  });

  await test("service worker: zero unchecked errors across the whole run", async () => {
    await sleep(500);
    assert(
      swErrors.length === 0,
      `sw errors: ${swErrors.slice(0, 3).join(" | ") || "none"}`,
    );
  });

  clearTimeout(globalWatchdog);
  await browser.close();
  server.close();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
