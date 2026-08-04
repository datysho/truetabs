# CLAUDE.md

TrueTabs - Chrome MV3 extension that keeps the tab strip organized: grouping by rules/domains/AI, directed dedup, stale-tab archive with undo, one layout engine ("groups at front" + group/tab order). Store package is built from `extension/`.

## Commands

- Gate: `./gate.sh` - the single entrance before any merge or release: manifest parses, version matches the built package, no conflict markers, required files present, then the e2e suite TWICE (flake control). `./gate.sh --quick` skips the suite. Green on 2026-08-04: 2x164 contracts, zero failures.
- Test: `cd test && npm test` - the suite alone; run TWICE before any merge or release (flake control); 164 e2e contracts against real Chrome for Testing. Filter one test: `ONLY="substring" npm test`; watch it live: `HEADFUL=1 npm test`.
- Assets: `cd test && node shots.mjs && node shot-social.mjs` - regenerate store screenshots and social previews from the live CSS; every file must be an exact legal CWS size (checked by machine, never by eye).
- Package: `./package.sh` - guarded build: strips the dev key, keeps a single zip in `dist/`, asserts the packaged manifest version matches source. Rebuild after ANY version bump; a stale zip is a store rejection.
- Standing repro: `cd test && npm run test:appflow` - real `window.open` flows (app branch links, OAuth hops, redirect chains, blanks filled late) against the live build; prints what survived. The chronic class is "automation kills a tab an application opened".
- Standing repro: `cd test && npm run test:pip` - opens a real Document Picture-in-Picture window (a call's mini window) beside managed groups and reports anything of ours that reaches it. The class is "a window that reports `normal` is not necessarily a tab strip".

## Process

Full pipeline (change classes, gates, release checklist): `~/Clemond/system/dev-process.md`.
Before dev work: read the Дистиллят of `~/Clemond/system/lessons/lessons-dev.md`; grep `~/Clemond/system/lessons/` for the symptom before fixing any bug.
Feature specs live in `docs/specs/` (project v1 spec: `docs/SPEC.md`); the spec is approved before build and is the single source across the boundary - divergence goes back into the spec, never silently improvised around.
Version bumps on EVERY landed change - patch for a fix, minor for a feature, major for a break. The version marks the build, not the shipment: waiting for a release day means two different builds answer to one number. A bump runs `./package.sh` in the same block of work (a stale zip is a store rejection).
Release: fill the "Submission checklist" in `STORE_LISTING.md`; dogfood and CWS submit are Michael's steps.

## QA invariants (non-negotiable, survive without the vault)

1. Every acceptance behavior has a named automated test; the spec's behavior-test table is the coverage report.
2. Every bugfix ships with a regression test proven to fail on the old code (red/green).
3. Platform limits (CWS 132-char descriptions, 1280x800 screenshots, quotas) live in tests, not memory.
4. Suite runs twice green before merge/release; a flake is a bug, not a re-roll.
5. Test fixtures reach real-user magnitudes (55 tabs, not 3).
6. Chronic bug classes get standing repro scripts kept runnable.

Plus: no fix without investigation (root cause + tested hypothesis); after 3 failed fixes in a row - stop, the class needs an invariant, not a fourth point-fix.

## Process overrides

None.

## Gotchas

- MV3 kills the service worker after ~30s without a `chrome.*` call - long AI work runs under the keepalive heartbeat; "work in progress" flags in `storage.session` outlive the worker and are cleared on init (lesson mv3-worker-death-mid-ai).
- `chrome.storage` get/set are not atomic - every read-modify-write of a shared key goes through the serializer (lesson selfclosed-rmw-race).
- The action popup dies synchronously on focus loss - dispatch post-action work with no `await` between (lesson popup-teardown-async).
- All layout/ordering behavior lives in the single layout engine - never add a point-optimizer beside it, it will drift into a split-brain (lessons feature-interaction-matrix, split-brain-recurrence).
- Cold start is settle-then-adopt behind the readiness gate - no auto dedup/archive/group while the session restores (lesson mirror-cold-start-cascade).
- Engine self-op markers are set BEFORE the API call and consumed by the event they produce, on every branch; handlers judge by the event payload, not re-read state.
- Defensive automation (strikes, pauses) must be visible in the popup with one-click resume - invisible self-disabling reads as "broken" (lesson invisible-safety-reads-as-broken).
- `window.type === "normal"` does NOT mean "tab strip": Chrome files a Document Picture-in-Picture window (the mini window Meet opens mid-call) as `normal` and puts a real `about:blank` tab in it. `canHostTabs()` is the only judge - it weighs `alwaysOnTop`, and a second copy of that judgment anywhere is the drift that shipped v1.20.3 (lesson window-type-is-not-a-tab-strip; guarded by an e2e contract).
- "Which site is this group about" has exactly one answer: `siteKeyOf()` - the registrable domain normally, the full host once the family outgrew `subdomainSplitAfter` and split. Who is split is decided by `splitFamiliesFor()` and applied by `reconcileSplits()`; every other path (commit, Organize, review, re-home, re-adopt) only READS the key. A third place that decides is the split-brain this shape exists to prevent (spec subdomain-split).
- A group label is never compared as a raw string: the model spells one topic "YouTube" this run and "Youtube" the next, and the group registry lives in `storage.session` - empty after every browser start while the groups it described are still on the strip. `labelKey()` is the only judge of "same label", and "which topics exist" is read from `chrome.tabGroups.query` after a `readoptGroups()` pass, never from the registry alone (lesson ai-label-drift-and-forgotten-groups; guarded by an e2e contract).
- Chrome does NOT distinguish a script-opened tab from a hand-opened one: `window.open`, `<a target=_blank>` and `tabs.create` all commit as `link` with an opener id. Any rule about "who opened this" must be built from the opener's own site, never from the transition (spec app-flows-and-popup-automation).
- When a feature is cut, sweep STORE_LISTING/PRIVACY/locale texts - they drift and mislead CWS reviewers (lesson store-texts-drift).
- Full lesson corpus and registry: `~/Clemond/system/lessons/` (this repo's rows mostly in lessons-dev.md).
