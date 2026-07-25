# Spec: a crowded site group splits by subdomain

Class: feature · Approved 2026-07-25 (Michael, "вперёд") · Advisor score: 7/10 - it fixes a real failure of the site bucket (one `google.com` group swallows console, docs, mail and drive and stops being navigation), and it fits the codebase's own idiom of one judge per question: the site key becomes a function instead of a hardcoded `registrableDomain` call in eleven places. The score is not higher because the feature changes the identity of groups that already exist - every site group is renamed once, and group identity is what saved-group chips, signatures and re-adoption are built on - and because a population-dependent key is by nature a moving target, so hysteresis, not correctness alone, decides whether the strip feels calm · Approval: pending (2026-07-25)

## Goal block
- What must exist: while a registrable domain holds no more than N tabs in a window (N = setting, default 5), nothing changes - one group, `Google (google.com)`. The moment it holds more than N, every subdomain of that domain that has at least two tabs leaves for its own group - `Console (console.google.com)`, `Docs (docs.google.com)` - and the single-tab subdomains stay in the domain group. When the family shrinks back under the threshold and stays there, the split groups merge back into the domain group.
- How we verify: e2e - a sixth `google.com` tab with a 2-tab `console.` subdomain produces a `Console (console.google.com)` group and leaves the singletons in `Google (google.com)`; closing back under the threshold merges them again one review later; `off` in the setting keeps a single group at any size.
- Do not touch: rule (custom) groups and bookmark groups - a standing order from the user outranks any bucket arithmetic; AI topic groups, including their titles; the "Other" catch-all contract; dedup identity (`dupeKey`), archive semantics, discard tiers; the layout engine's ordering contract (this feature produces groups, it never orders them).
- Stop/pause when: the split needs its own timer, its own placement path, or a second answer to "which group does this tab belong to". Any of the three means a split-brain beside the one engine (lessons feature-interaction-matrix, split-brain-recurrence) - stop and return to the spec.

## Question round
| Question | Customer answer |
|---|---|
| Split shape once the threshold is crossed: peel subdomains with 2+ tabs, or split every subdomain out? | Peel. Subdomains with 2+ tabs get their own group, single-tab subdomains stay in the domain group (2026-07-25) |
| Does a shrunk family merge back, and when? | Yes - on the next background review, after a delay, not the instant a tab closes. An explicit Organize merges at once (2026-07-25) |
| How is a subdomain group titled? | Change the existing title mechanic for site groups: `Google (google.com)`, `Console (console.google.com)`. AI groups keep their titles unchanged (2026-07-25) |
| "More than 5" - which tab triggers it? | The 6th: strictly greater than N. N is a setting, default 5, `off` disables the whole behavior (2026-07-25) |

## Build divergences (fed back from the implementation)
1. **The loopback label.** The customer's screenshot mid-build: two `127.0.0.1:PORT` tabs grouped under the title "127", which names nothing. Added to scope - `cleanLabel` answers "Localhost" for every loopback spelling (`127.0.0.0/8`, `::1`, `localhost`, `*.localhost`). Deliberately **not** done: folding those spellings into one site key. `127.0.0.1:3000` and `localhost:5173` can be two different servers to the person running them, and the e2e suite uses exactly that pair to mean "two different sites" - collapsing the key would have rewritten the site model of the whole suite to fix a label.
2. **Titles of one-word sites.** `siteGroupTitle` drops the parenthetical when the label already IS the key: "Localhost", not "Localhost (localhost)". Same rule covers any intranet single-label host.
3. **The commit path drafts from the family group.** Peeling by reconciliation alone missed one real case: the commit that crosses the threshold may be the SECOND tab of a subdomain whose first one already sits in the domain group, and reconcile could not see the pair (the newcomer was still loose). `groupOnCommit` may therefore pull a peer out of the family group - only while that family is split, and never out of a protected or hand-made group.
4. **Test fixtures needed real subdomains.** Loopback cannot express "a family and its subdomain", so the harness resolves `*.shop.test` to the fixture server through `--host-resolver-rules` and serves it on any Host. `.test` is reserved by RFC 6761, so the fixtures can never reach a real site.

## Scope and non-goals
- In scope: the site key (`registrableDomain` vs full host) behind one function; the split plan per window; the merge-back with a settle delay; the new site-group title format including a one-time migration of existing site groups; one new setting with its options-page control and locale strings; e2e contracts for all of it.
- Non-goals: splitting by path (`github.com/org`) - a path is not an origin and the group would fight every navigation; per-domain overrides ("split google, never split figma") - the custom rule groups already cover an explicit intent, and a second per-domain registry would be the third place that answers "where does this tab go"; a popup control for the threshold (options page only, it is a tuning knob, not a daily switch); renaming AI, rule, bookmark or "Other" groups.

## Interaction matrix
| Existing feature | Where they collide | Decision |
|---|---|---|
| Custom rule groups (`routeCustoms`) | Rules run before site buckets and can claim a subdomain (`console.google.com` in a rule) | Rules win, unchanged. A tab claimed by a rule never reaches the site bucket, so it also never counts toward the family total - the split reads only what the site bucket may actually place |
| Bookmark groups | Same precedence question | Same as rules: untouched, and their tabs are out of the pool before counting |
| AI topic mode (`smartAssign`) | Topic mode owns clustering; the site path runs only as its fallback | The split lives inside the site path, so it applies wherever site buckets are minted (site mode, explicit Organize, the site fallback of a dead or failed tier) and nowhere else. Topic group titles keep their current format - the model's label is the title |
| `Other` catch-all | Peeled singletons could be read as leftovers | They are not leftovers: peeling deliberately leaves them in the domain group, so nothing new arrives in "Other". A domain group that ends up at one member is handled by the lone-group floor, not by this feature |
| Lone-group dissolve (`dissolveLoneGroups`) | A split can leave the base group with one tab | The floor stays the only judge of "a group of one": it dissolves the base group, and the freed tab is re-filed by the normal pass. The split never dissolves anything itself |
| Restart re-adoption (`readoptGroups`) | The majority check compares `registrableDomain(member.url)` to `sig.domain` | The check moves to the site key: a subdomain group re-adopts on a majority of members whose **host** matches, a domain group on a majority whose registrable domain matches. Signatures written before this version carry no site key and are read as domain-keyed (backward compatible) |
| Group signatures / ownership (`upsertGroupSig`, `removeGroupSig`) | Keyed by title+color, and titles change | The migration rename swaps the signature in the same step it renames (remove old, upsert new), registry first. A missed swap disowns the group at the next restart |
| `tabGroups.onUpdated` disown rule | Any title differing from the registry entry reads as "the user claimed it" | Our rename writes the registry entry **before** the API call, so the event arrives with `group.title === ours.title`. This is the existing creation idiom, not a new exception; a self-op marker is not enough here because the handler does not consume one for renames |
| Protected titles (`protectedGroups`) | A protected group must never be touched | Skipped by both the migration rename and the split: a protected site group keeps its title and its members |
| Twin guard in `createOurGroup` | Reuse requires the same kind and the same `domain` | The kind check compares the site key, so `Google (google.com)` and `Console (console.google.com)` are different kinds of the same family and never adopt each other's tabs |
| Strikes (`isStruck("group", domain)`) | A user fighting a group retires it for the session | Strikes key on the site key: fighting the console group does not retire the whole google family, and vice versa |
| Navigation re-homing (`reviewMismatched`, `st.domain`) | A tab moving console -> docs stays in the same family | While the family is split, re-homing judges by site key, so the tab moves to its sibling group. While it is not split, nothing changes |
| Sorting (`sortGroups: "title"`) | Titles now carry the host | Purely a consequence: `Console (console.google.com)` sorts under C, as its label always did. The layout engine is untouched |
| Dedup, archive, discard | Group membership is irrelevant to them | No interaction. Archive's `archiveForeignGroups` still reads ownership, which the split preserves |
| Undo Organize (`rememberOrganize`) | Undo dissolves only what the run minted | Split groups minted by an explicit run are recorded like any other created group, so undo restores the pre-run strip |
| Native saved-group chips (native-groups-compat) | A renamed group is a different chip identity | Accepted and stated: the one-time migration changes the title of every site group, so an existing saved chip of `Google` is not the same name as `Google (google.com)`. This is the cost of the title decision and it is paid once |
| Store screenshots (`test/shots.mjs`) | Screenshots show group titles | Regenerated in the same block of work; the release audit reads them (lesson release-screenshot-needs-semantic-fixture) |

## Three-pillar pass
- SOLID: one new module-level judge, `siteKeyFor(url, splitFamilies)`, replaces every hardcoded `registrableDomain` call on the grouping path (SRP - "which site is this group about" is one question); the split policy enters `organizePool`/`groupOnCommit` as data (the set of split families for that window), not as a branch inside each call site (OCP - the placer gains a parameter, its algorithm is unchanged); everything downstream depends on the site key abstraction rather than on "registrable domain" concretely (DIP).
- Zen: the split plan is derived from the live window on every pass, never stored as truth - the only stored state is one timestamp per family that is under the threshold, which is what hysteresis physically needs. The new title format makes the old label-collision fallback in `groupTitleFor` dead code (a host is unique) - it is deleted, not left beside the new rule.
- Infostyle: one setting label, one hint, one locale key per language; the hint states the behavior and the number, not a benefit ("Domains with more than N tabs split by subdomain: console.google.com becomes its own group").
- Engine parity: n/a - project repo, not the twin's base.

## Data and schema deltas
- Settings: `subdomainSplitAfter: 5` (number; `0` = off). `normalizeSettings` gains numeric handling - integer, clamped to `[0, 99]`, non-numbers fall back to the default. This is the first numeric setting in the schema; the branch is generic, not a special case for this key.
- Group registry entry (`ourGroups[gid]`) gains `siteKey` (string or null). `domain` keeps its current meaning - the registrable domain, i.e. the family - so the family relation survives a split. Entries written before this version have no `siteKey` and are read as `siteKey = domain`.
- Group signature (`ourGroupSigs[]`) gains the same `siteKey`, with the same fallback on read.
- `storage.session`: `splitSettle` - a map `windowId:domain -> timestamp` recording when a split family first fell to or under the threshold. Session-scoped by design: after a restart the plan is re-derived from the live strip, which is the correct source (lesson ai-label-drift-and-forgotten-groups).
- Migration: no storage rewrite. The title migration is behavioral and idempotent - a review pass renames our site groups whose title is not in the new format, one group at a time, registry first.

## Edge-case catalog (with resolutions)
- Family over the threshold, but no subdomain has 2 tabs (six distinct hosts) - no split. Peeling would mint nothing and only churn the registry; the domain group stays as it is.
- Family over the threshold with one qualifying subdomain and two singletons - one peel, base group keeps the singletons.
- Split family drops back to the threshold or below - the settle stamp is written; the merge happens on a review pass at least `SPLIT_SETTLE_MS` (2 minutes, i.e. never the same tick) later, and an explicit Organize merges immediately. Rising back over the threshold before the settle expires clears the stamp and nothing moves.
- A tab is added to a split family - the commit path uses the same site key, so it joins its subdomain group when one exists, otherwise the base group (and mints a subdomain group once its host reaches two loose tabs, exactly like the domain rule).
- The user renames a peeled group - the existing disown rule applies unchanged: it becomes theirs forever, and the merge-back never touches it.
- The user drags a tab out of a peeled group - the existing `ungroupedByUser` rule applies: hands off for the session.
- Threshold changed while groups are split (5 -> off, or 5 -> 20) - the next review re-derives the plan; going under the threshold routes through the same settle delay, so switching the setting does not tear the strip apart mid-keystroke.
- `www.` and the bare host - `www.google.com` and `google.com` are the same site key (the `www.` strip already happens in `registrableDomain`; the host key strips it too).
- IP literals, `localhost`, hosts with a port - they have no subdomain structure worth splitting; the site key is the host as-is and the family can never split.
- Non-website tabs (`file://`, extension pages) - excluded from the site path before counting, as today.
- A family split across two windows - counting is per window, as all placement is. Window A may be split while window B is not.
- Two windows, same subdomain - each window gets its own group; the twin guard is per window, unchanged.
- Legacy group titled `Google` and a fresh `Google (google.com)` in the same window - the migration renames the legacy one first; the twin guard then sees one label and reuses instead of minting.
- Protected title, split threshold crossed - no split, no rename. The user named it; the group is theirs.
- Chrome's group-title length - a long host makes a long title. Accepted (customer's title decision); the strip truncates visually and the full title is in the tooltip.

## Test plan (behavior -> test)
| Behavior | Test name |
|---|---|
| Six same-domain tabs with a 2-tab subdomain peel that subdomain into its own group | groups: a crowded domain peels a 2-tab subdomain |
| Single-tab subdomains stay in the base domain group after a peel | groups: a peel leaves single-tab subdomains in the domain group |
| Six tabs across six distinct hosts do not split | groups: a crowded domain with no 2-tab subdomain stays one group |
| At or below the threshold nothing splits | groups: a domain at the threshold keeps one group |
| `subdomainSplitAfter: 0` keeps one group at any size | groups: the split setting off keeps one domain group |
| A shrunk family merges back on a later review, not on the closing tick | groups: a shrunk split family merges back after the settle delay |
| Rising back over the threshold before the settle expires cancels the merge | groups: a family that refills before settling stays split |
| An explicit Organize merges a shrunk family at once | groups: Organize merges a shrunk split family immediately |
| A new tab of a split subdomain joins the subdomain group, not the base group | groups: a new tab joins its subdomain group while the family is split |
| Site group titles carry label and host | groups: a site group is titled Label (host) |
| A legacy-titled site group is renamed once and stays ours | groups: a legacy site title migrates without losing ownership |
| A protected site group is neither renamed nor split | groups: a protected site group is left alone by the split |
| AI topic group titles are unaffected by the site title format | groups: a topic group keeps its model-given title |
| A subdomain group re-adopts after a restart on a host majority | groups: a subdomain group survives a restart |
| A rule group claiming a subdomain wins over the split | groups: a rule group outranks the subdomain split |
| A loopback group is labelled Localhost, never "127" | groups: a loopback address is labelled Localhost, not 127 |

## Build order
1. Site key behind one function - `siteKeyFor`, registry/signature `siteKey` field with the legacy fallback, every grouping call site routed through it. Done when: the suite is green with no behavior change (the split plan is always empty at this milestone) and no `registrableDomain` call remains on the grouping path.
2. Title format plus the one-time migration rename (registry first, signature swapped in the same step, protected titles skipped). Done when: the legacy-title and protected-group tests pass and no group is disowned by its own rename.
3. The setting - schema numeric support, default 5, options control, locale strings for every shipped language. Done when: the setting round-trips through storage and the options page paints it on the first frame.
4. The split plan - derived per window, applied in `bucketBySite` and on the commit path. Done when: the peel, no-peel and threshold tests pass.
5. Merge-back with the settle stamp; explicit Organize merges at once. Done when: the settle, cancel and Organize tests pass.
6. Release hygiene - version 1.21.0, `./package.sh`, store screenshots regenerated, `STORE_LISTING` group text checked against the new behavior. Done when: the suite runs twice green and the packaged manifest version matches source.

## Risks and open questions
- Identity churn from the rename: every existing site group changes title once, and title is the ownership key. Recommendation - registry-first rename with the signature swapped in the same step, plus the legacy-title test; treat any disown seen in testing as a red bug, not a flake.
- Flapping (split, merge, split) around the threshold: recommendation - the settle stamp is the only hysteresis, and it is asymmetric on purpose (split is instant, merge waits). If flapping still shows in dogfood, raise `SPLIT_SETTLE_MS`, never add a second timer.
- Long titles on a narrow strip: the customer chose `Label (host)`. Recommendation - ship it, look at it in dogfood; the format lives in one function if it needs shortening.
- Saved-group chips of the old titles remain in Chrome's saved groups after the migration. Recommendation - state it in the release note; do not touch the user's saved chips programmatically.
- The e2e suite is the only guard for a population-dependent key, and the suite has a known cascading flake (2026-07-23 observation). Recommendation - write the run logs to a file for this feature's runs instead of grepping, so a cascade is diagnosable if it recurs.
