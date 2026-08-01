# Spec: stale tabs can be unloaded instead of closed, and the trade is stated in the product

Class: feature · Advisor score: 7/10 - one setting replaces a boolean that already existed, the third mode is today's behaviour renamed, and it removes the cause of a defect the platform will not let us fix (our own auto-groups pile up as orphaned saved groups because closing their last tab leaves the saved entry alive); the score is not higher because the pure "unload" mode turns off the product's main job - the strip stops shrinking - and because unloading is a device-local action inside a browser whose tab groups are synced, which is a promise mismatch we can only warn about, never resolve · Approval: Michael, 2026-08-01

## Goal block
- What must exist: one setting decides what happens to a stale tab - archive it (close, as today), unload it from memory (never close), or unload at half-threshold and archive at the threshold (today's `discardStale: true`). Wherever the unload mode is on, the product says plainly that unloading is device-local while archiving travels to every synced device.
- How we verify: e2e - the archive mode closes and the discard mode never closes; the discard mode unloads at the full threshold, not at half; the options page shows the sync note only in the unload modes; the archive page explains its own emptiness under the unload mode; `discardStale: true` migrates to `discard-then-archive`.
- Do not touch: the archive exclusion fence (`archiveCandidates`), the close choke point (`closeTabsGuarded`), the layout engine, dedup, grouping, collapse. This feature decides WHICH action a stale tab gets, never which tabs are stale.
- Stop/pause when: the discard path needs its own timer, its own staleness clock, or its own copy of the exclusion fence. All three mean the mode has become a second archive engine, and one engine is the point (lessons feature-interaction-matrix, split-brain-recurrence).

## Question round
| Question | Customer answer |
|---|---|
| Delete the whole group when its last tab goes, including the tabs that are not visible? | Impossible and proven so, see "What the platform refuses" below. Answer landed as: keep per-tab staleness, and stop creating the orphans in the first place (2026-08-01) |
| Unload as a third mode, or a plain toggle? | Three modes: `archive`, `discard`, `discard-then-archive`; the existing `discardStale` migrates (2026-08-01) |
| A protected tab (active, audible, allowlisted, TruePin-locked) inside a cooled group | Holds the whole group - never eat a group down to a tail (2026-08-01) |
| Foreign (hand-made) groups | Unchanged: `archiveForeignGroups` stays the only door (2026-08-01) |
| Say the sync trade-off where? | "Explicitly in the product" - customer's words. Resolved as four surfaces plus the store text (2026-08-01) |

## What the platform refuses (recorded so this is not re-litigated)
Measured 2026-08-01 against Chrome 148.0.7778.97, extension loaded, profile inspected directly.

1. `chrome.tabGroups` exposes `get, move, query, update` plus four events. There is no remove, and saved groups are not queryable at all.
2. Closing every tab of a group leaves its `saved_tab_group` record ALIVE in `Default/Sync Data/LevelDB` (verified by replaying the write-ahead log: the per-tab entities are deleted, the group entity is not).
3. `chrome.tabs.ungroup` on every member leaves the record alive too. The UI menu item "Ungroup" deletes a saved group; the API call of the same name does not.
4. No `chrome://flags` switch disables saving/syncing groups on desktop, and no enterprise policy was found for it (`TabGroupSharingSettings` covers sharing only).

Consequence: an extension cannot delete a saved tab group, and every auto-group we mint becomes a saved group the moment it exists. The only lever we hold is to stop emptying groups - which is exactly what the `discard` mode does.

## Scope and non-goals
- In scope: the `staleAction` setting with migration, the tick branches, a daily unload counter, four in-product texts (options label+hint, options conditional note, archive empty state, popup mode line), store/README text, eight locales, the tests for all of it.
- In scope, small and separate: an archived tab keeps its group name when the group dissolved out from under it (see Design, part 2).
- Non-goals: deleting saved tab groups (impossible, above); detecting whether the user has sync on (would cost the `identity` permission, which reports profile sign-in and not tab-group sync - a permission with no honest call-site fails our own CWS audit); a per-group or per-site choice of action; a memory-pressure trigger (Chrome's own Memory Saver owns that heuristic); changing the default.

## Design

### Part 1 - one setting decides the action

**The setting.** `staleAction: "archive" | "discard" | "discard-then-archive"`, default `archive`. `discardStale` is retired in `normalizeSettings` the way `groupAuto`, `sortMode` and `smartOther` already were: `discardStale === true` maps to `discard-then-archive`, anything else to `archive`. The retirement is idempotent - the old key only applies while the new one is absent.

**The tick.** `tick()` keeps one staleness clock (`archiveAfterMs`) and one candidate set (`archiveCandidates`). Only the verb changes:

- `archive` - candidates go to `archiveBatch`. No discarding at all. Today's behaviour with `discardStale: false`.
- `discard` - candidates are unloaded, never closed: `chrome.tabs.discard` at the FULL threshold, `archiveBatch` is not called. Half-threshold does not exist in this mode - halving is the "before the archive gets you" tier, and in this mode nothing gets you.
- `discard-then-archive` - today's behaviour with `discardStale: true`: a tab past half the threshold is unloaded, a tab past the threshold is archived. Never both in one tick.

The exclusion fence is not duplicated. In the `discard` mode the tabs to unload ARE the archive candidates - the same `archiveCandidates` output, so pinned/active/audible/allowlisted/locked/struck/working-set-group tabs are excluded by the one fence that already exists. The half-threshold pass in `discard-then-archive` keeps its own loop (it must exclude the candidates, being the earlier tier) and its own smaller fence, unchanged from today.

Already-discarded tabs are skipped (`tab.discarded`), so a quiet browser does not re-issue the call every minute.

**A counter, because invisible work reads as broken.** `discardedToday` joins `archivedToday`/`dedupedToday`/`sweptToday` in the daily counters and rides `uiGetState` to the popup. Lesson invisible-safety-reads-as-broken: a mode whose whole job is to leave no trace must show its own trace somewhere.

**Measured platform facts this rests on** (Chrome 148, verified in the harness, recorded here per QA invariant 3):
- `chrome.tabs.discard` keeps the tab id (the returned tab and every later `tabs.get` carry the same id), keeps group membership, keeps url and title, sets `discarded: true`, and does not move `lastAccessed`.
- Because `lastAccessed` does not move, an unloaded tab stays stale forever - the `tab.discarded` skip is what stops the loop, not the clock.

### Part 2 - a freed tab keeps its group name

`dissolveLoneGroups` ungroups the last member before the tab is stale; when that tab is archived on a later tick, `groupInfoOf` reads `groupId === -1` and the archive row loses the group. Restoring it then drops it loose. Fix, one line of state: the enforcer records `lastGroup: {title, color}` on the freed tab's state before it ungroups, and `archiveBatch` falls back to that when the tab has no live group. No new mechanism, no new pass - the archive already reads tab state in the same loop.

### Part 3 - the sync trade-off, stated four times

The asymmetry to communicate: closing is an event that sync carries to every device; unloading is a local memory state that stays on this machine. A user who switches to `discard` expecting their other devices to get tidier gets the opposite - nothing changes there, and the archive page goes permanently empty.

Where it is said, and why there:
1. **Options, permanent hint under the setting** - the difference must be readable BEFORE the choice, not after.
2. **Options, conditional note** - shown only in the unload modes, by the mechanism that already exists for `optAutoGroupNeedsAi` (`options.html:376`, `options.js:118`). Class `note`, not `err`: this is a property of the mode, not a mistake, and red would lie.
3. **Archive page empty state** - under the unload mode the archive is empty forever; without a reason printed there, that reads as a broken extension (lesson invisible-safety-reads-as-broken).
4. **Popup** - the mode is visible where the user looks daily, next to the day's number.
5. Plus `STORE_LISTING.md` and `README.md`, so the mode is not a surprise after install and the CWS reviewer sees an honest description.

English is canon, seven locales follow. Texts (en canon, ru as the second reviewed language):

| Key | en | ru |
|---|---|---|
| `optStaleAction` | What happens to stale tabs | Что делать со стухшими вкладками |
| `optStaleActionHint` | Archiving closes a tab and every synced device sees it go. Unloading frees memory on this device only. | Архив закрывает вкладку, и это видят все устройства с синхронизацией. Выгрузка освобождает память только на этом. |
| `optStaleActionArchive` | Archive them (close) | Архивировать (закрыть) |
| `optStaleActionDiscard` | Unload from memory | Выгружать из памяти |
| `optStaleActionBoth` | Unload first, archive later | Сначала выгружать, потом архивировать |
| `optStaleActionSyncNote` | Unloading is local. The tab stays open, so a synced tab group still carries it to your other devices, loaded as usual. Only archiving takes a tab off every device. | Выгрузка местная. Вкладка остаётся открытой, поэтому синхронизированная группа несёт её на другие устройства - там она загружена как обычно. Убрать вкладку со всех устройств может только архив. |
| `archiveEmptyDiscard` | Nothing here: stale tabs are unloaded from memory, not closed. Change that in Settings. | Пусто: стухшие вкладки выгружаются из памяти, а не закрываются. Поменять - в настройках. |
| `popStaleActionDiscard` | Unloading, not closing - $1 tabs today, this device only. | Выгружаю, не закрываю - сегодня $1 вкладок, только на этом устройстве. |

`optDiscard`/`optDiscardHint` retire with the checkbox.

## Interaction matrix
| Existing feature | Intersection | Resolution |
|---|---|---|
| Archive (`archiveCandidates` fence) | Both modes act on the same candidate set | One fence, one clock; the mode picks the verb only. The discard mode never widens the set |
| Archive TTL / archive page | Under `discard` nothing is ever written | Archive stays fully functional for manual archiving and old rows; the empty state explains itself |
| `discardStale` (retired) | Same behaviour, new name | Migrates to `discard-then-archive`; the half-threshold pass is unchanged code |
| Undo batch / notification | Nothing is closed under `discard` | No batch, no notification, nothing to undo - correct, because nothing was lost |
| Dedup | A discarded duplicate is still a duplicate | Unchanged: a discarded tab keeps url and title, so dedup sees it exactly as before |
| Grouping / lone-group dissolve | Discarded tabs stay in their groups | Unchanged. This is the point: groups stop emptying, so no new orphaned saved groups |
| Group collapse (`groupCollapseAfter`) | The strip does not shrink under `discard` | Collapse is the compensation and already runs on the same tick; no change |
| TruePin family lock | Locked tabs must not be touched | Covered by the shared fence (`isFamilyLocked` inside `archiveCandidates`), plus the explicit skip in the half-threshold pass |
| Circuit breaker / close tokens | Unload is not a close | Takes no close token. Bounded by the candidate count, same as the existing half-threshold pass |
| Settle gate / pause | Cold start looks like mass staleness | Unchanged: the whole tick body is already behind `isSettled()` and `isPaused()` |
| Counters and popup stats | A new daily number | `discardedToday` joins the existing counter record; the date-roll logic is shared |
| Store texts | A cut or changed feature drifts the listing | Listing and README updated in this same block of work (lesson store-texts-drift) |

## Three pillars
- SOLID: SRP - the tick decides the verb, the fence decides the set, neither learns the other's job; OCP - the third mode is today's code path renamed, not rewritten; DIP - the options page reads the schema's enum, so a new mode needs no page logic.
- Zen: one obvious way to answer "what happens to a stale tab" (one setting); the special case - no half-threshold in pure `discard` - is stated, not smuggled; errors do not pass silently, which here means the mode never works invisibly (counter, empty-state text, popup line).
- Infostyle: every new string states a fact and its consequence, no scare words, no praise; the note says what unloading does NOT do rather than implying it is dangerous; "device-local" is spelled out instead of hinted.
- Engine parity: n/a - extension code, outside the vault's two-engine surface.

## Data deltas
- `settings.staleAction` (sync storage, enum, default `archive`).
- `settings.discardStale` retired with a mapping in `normalizeSettings`.
- `counters.discardedToday` (local storage, integer, rolls with the existing daily record).
- No new storage keys, no schema version bump, no migration script - both changes ride `normalizeSettings` and the counters record, which tolerate absent fields by construction.

## Edge cases (with resolutions)
- A tab is already discarded (by us or by Chrome's Memory Saver): skipped by `tab.discarded`, no repeat call, no counter bump.
- The user clicks a discarded tab: Chrome reloads it, `lastAccessed` moves, staleness restarts. Nothing of ours is involved.
- `archiveAfter: "off"` with `staleAction: "discard"`: no clock, so nothing is unloaded. Correct - `archiveAfter` is the staleness clock for both verbs, and its name is now slightly narrow; renaming it is a separate change and not worth breaking stored settings over.
- Mode switched from `discard` to `archive` while dozens of tabs sit unloaded: the next tick archives them normally. Discarded tabs are ordinary archive candidates; closing a discarded tab is the same close.
- Manual "Archive now" (`ui:archiveStaleNow`) under `discard`: still archives. An explicit command outranks the automatic mode - the two-explicit-commands-disagreed rule (a mode governs automation, a click is the user).
- The last tab of a group is unloaded rather than closed: the group survives, so no lone-group dissolve and no orphaned saved group. This is the intended cure.
- A discarded tab is dragged out of its group by hand: unchanged, the strike/hands-off logic reads events, not load state.
- `discard-then-archive` with a threshold of 6h: the half tier fires at 3h exactly as today.
- The archive page under `discard` with old rows still present: rows render normally; the empty-state text only appears when the list is actually empty.
- A freed tab is put into a DIFFERENT group by hand, that group is later ungrouped by hand, and the tab is archived: the archive row carries the older `lastGroup` name from the enforcer. Accepted rather than fixed: the fallback only fires when the tab has no live group, the wrong answer is a label in one archive row, and the alternative (clearing `lastGroup` on every join) puts a write on the commit hot path for a case nobody reported.

## Test plan (behavior - test)
| Behavior | Test name | Red on old code |
|---|---|---|
| `discard` mode unloads a stale tab and never closes it | `stale: discard mode unloads at the threshold and closes nothing` | yes |
| `discard` mode does not unload before the full threshold | `stale: discard mode waits for the full threshold, not half` | yes |
| `archive` mode closes and never discards | `stale: archive mode closes and leaves nothing discarded` | lock |
| `discard-then-archive` keeps today's two tiers | `stale: discard-then-archive unloads at half and archives at the threshold` | lock |
| An already-discarded tab is not re-discarded and not counted twice | `stale: an unloaded tab is not unloaded again` | yes |
| The exclusion fence holds in discard mode (pinned, active, audible, allowlisted, locked) | `stale: discard mode respects the archive exclusions` | yes |
| `discardStale: true` migrates to `discard-then-archive` | `settings: discardStale migrates to staleAction` | yes |
| A discarded tab keeps id, group, url and title | `stale: discarding keeps the tab id and its group` | structural |
| The options page shows the sync note only in the unload modes | `options: the sync note follows the stale action` | yes |
| The archive empty state explains the unload mode | `archive: the empty state names the unload mode` | yes |
| The popup shows the unload mode with today's count | `popup: the unload mode is visible with its daily count` | yes |
| A tab freed by a lone-group dissolve is archived with its group name | `archive: a freed tab keeps its group name in the archive row` | yes |

Result: 178/178, twice green on the final code (runs 5 and 6 of the session). Red proven by reverting `extension/` to the pre-feature code and re-running four of the contracts: the discard mode timed out waiting for an unload, the freed-tab row came back with `groupTitle: null`, the options note element did not exist, and the migration returned `undefined`. One run mid-session (run 2) collapsed at 105/178 with "Execution context is not available in detached frame or worker" - the known cascade class from 2026-07-23, not a regression of this feature; recorded as an observation rather than waved off.

Red column labels as in `lone-group-dissolve.md`: **yes** - proven failing on pre-feature code; **lock** - a guard that must not fire, proven by mutation; **structural** - green by construction, kept as a forward-looking platform contract (QA invariant 3: platform limits live in tests, not memory).

## Build order
1. Schema: `staleAction` enum, default, `discardStale` retirement - done when: a stored `discardStale: true` reads back as `discard-then-archive` and the old key is gone from defaults.
2. Tick branches + `discardedToday` counter - done when: the three modes behave as specced against the harness clock, exclusions hold, no double discard.
3. Part 2, `lastGroup` fallback in `archiveBatch` - done when: a freed lone tab archives with its group name and restores back into the group.
4. Options page: select, permanent hint, conditional note, retired checkbox - done when: switching modes shows and hides the note without a reload.
5. Archive empty state + popup mode line - done when: both read correctly under each mode.
6. Locales (8), README, STORE_LISTING - done when: no locale has a missing key and no store text still describes the retired checkbox.
7. Suite twice green, version bump to 1.22.0, `./package.sh` - done when: two clean runs, packaged manifest version matches source.

## Follow-up review, same day (shipped as 1.22.1)
The build passed its own tests and still left the interface saying "archive" where nothing is archived - the exact class the sync note exists to prevent, one layer up. Found by re-reading the surrounding surface rather than the diff.

- Every archive word in the popup now follows the mode: the automation switch (it owns the staleness clock, which every mode rides), the "ready to archive" tile, the day's counter (it counts unloads and reads `discardedToday`), and the explicit "Archive now" button, which in the unload mode says that it closes. `discard-then-archive` keeps the archive wording, because it does archive.
- The threshold is no longer called "archive tabs untouched for" - it is the clock every mode rides, so it reads "treat a tab as stale after", and the section heading is "Stale tabs", not "Auto-archive".
- `archiveAfter: "off"` used to kill the unload mode silently. The stale-action row now dims and says why, the same posture the sort rows already take.
- The batch notification governs nothing under the pure unload mode (no closes, no batch), so it dims there.
- The archive page still reads the mode once at boot; a mode changed in another tab leaves stale text until reload. Accepted for now - the popup listens to `storage.onChanged`, the archive page never did, and adding a listener is a change to that page's contract, not to this feature.

New contracts: `popup: every archive word follows the stale action`, `options: a dead clock dims the stale action instead of pretending`, `stale: the explicit archive command outranks the unload mode`.

## Risks and open questions
- The `discard` mode turns off the product's headline job: the strip stops shrinking and tabs accumulate without limit. Mitigated by naming it in the setting text rather than hiding it; if dogfood shows people picking it and then complaining about the strip, the next lever is a far second threshold (unload at 24h, archive at 30d), which the mode enum leaves room for.
- Users may read "unload" as "close" and lose work on reload. Chrome's own Memory Saver behaves identically, and the reload cost is stated in the existing discard hint text.
- The sync note cannot be conditional on the user actually having sync on (no honest API), so it is shown to everyone in the unload modes. Accepted: the text describes the mode, not the user.
- The saved-group pile-up remains for anyone staying on `archive`. Nothing in the platform can clear it; the README says plainly that only the user can delete saved groups, from the tab-group list in Chrome.

## Links
- Process: `~/Clemond/system/dev-process.md`
- Spec siblings: `lone-group-dissolve.md` (the group-of-one enforcer this rides beside)
- Lessons: invisible-safety-reads-as-broken, store-texts-drift, feature-interaction-matrix, split-brain-recurrence
- Platform evidence: measured 2026-08-01 on Chrome 148.0.7778.97 (see "What the platform refuses")
