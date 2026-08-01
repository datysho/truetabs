// TrueTabs - popup. All logic lives in the service worker; the popup only
// renders ui:getState and sends ui:* commands. Every click dispatches its
// message SYNCHRONOUSLY: an MV3 action popup is destroyed the moment focus
// leaves it, so nothing may await before the sendMessage call.

let windowId = null;
let state = null;

const $ = (id) => document.getElementById(id);
const t = (key, subs) => ttI18n.t(key, subs);
const send = (message) => chrome.runtime.sendMessage(message);

function applyTheme(v) {
  if (v === "light" || v === "dark") document.documentElement.dataset.theme = v;
  else delete document.documentElement.dataset.theme;
}

function localizeDom() {
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of document.querySelectorAll("[data-i18n-placeholder]")) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
  for (const el of document.querySelectorAll("[data-i18n-title]")) {
    el.title = t(el.dataset.i18nTitle);
  }
}

function setStatus(text, isError) {
  const el = $("status");
  el.textContent = text || "";
  el.className = isError ? "err" : "";
}

// Overlay scrollbar. The native bar is hidden in CSS - it would steal a layout
// lane under macOS "always show scrollbars", or shift the content sideways the
// moment it appears. We draw a thin thumb ON TOP of the list: full-width,
// symmetric content, nothing moves when scrolling begins. Wheel and trackpad
// scroll natively; the thumb is a live indicator and can be dragged.
function initOverlayScroll() {
  const scroll = $("scroll");
  const host = scroll.parentElement;
  const thumb = $("ttThumb");
  const INSET = 4; // .tt-scrollbar top+bottom insets (2px each)
  let hideTimer = null;

  function layout() {
    const { scrollTop, scrollHeight, clientHeight } = scroll;
    const scrollable = scrollHeight - clientHeight > 1;
    host.classList.toggle("scrollable", scrollable);
    if (!scrollable) return;
    const trackH = clientHeight - INSET;
    const h = Math.max(28, Math.round((clientHeight / scrollHeight) * trackH));
    const top = Math.round((scrollTop / (scrollHeight - clientHeight)) * (trackH - h));
    thumb.style.height = `${h}px`;
    thumb.style.transform = `translateY(${top}px)`;
  }
  function flash() {
    host.classList.add("scrolling");
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => host.classList.remove("scrolling"), 1000);
  }

  scroll.addEventListener(
    "scroll",
    () => {
      layout();
      flash();
    },
    { passive: true },
  );
  new ResizeObserver(layout).observe(scroll);
  // The group list is rebuilt on every render: recompute when it changes.
  new MutationObserver(layout).observe(scroll, { childList: true, subtree: true });

  thumb.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    thumb.classList.add("drag");
    thumb.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const startTop = scroll.scrollTop;
    const trackH = scroll.clientHeight - INSET;
    const range = scroll.scrollHeight - scroll.clientHeight;
    const span = trackH - thumb.offsetHeight;
    const onMove = (e) => {
      if (span > 0) scroll.scrollTop = startTop + ((e.clientY - startY) / span) * range;
    };
    const onUp = () => {
      thumb.classList.remove("drag");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });

  layout();
}

// Every archive word in this panel follows the stale action. Under the pure
// unload mode nothing is ever archived, so a switch that still says
// "auto-archive" and a tile that counts archived tabs are the interface
// lying about its own work - the same class the sync note exists to avoid.
// "Unload first, archive later" keeps the archive wording: it does archive.
function paintStaleAction(settings, counters) {
  const unloadOnly = settings.staleAction === "discard";
  $("archiveToggleLabel").textContent = t(unloadOnly ? "toggleUnload" : "toggleArchive");
  $("staleCountLabel").textContent = t(unloadOnly ? "statStaleUnload" : "statStale");
  $("archivedCountLabel").textContent = t(unloadOnly ? "statUnloadedToday" : "statArchivedToday");
  $("archivedCount").textContent =
    (unloadOnly ? counters.discardedToday : counters.archivedToday) || 0;
  // The explicit command still closes in every mode (a click outranks a
  // mode) - so in the unload mode the button says what it will do. The label
  // stays short enough for the button; the full sentence is its tooltip.
  $("archiveNowBtn").textContent = t(unloadOnly ? "actArchiveNowUnload" : "actArchiveNow");
  $("archiveNowBtn").title = unloadOnly ? t("actArchiveNowUnloadTitle") : "";
  $("staleMode").textContent = settings.staleAction === "archive" ? "" : t("popStaleActionDiscard");
}

function render() {
  if (!state) return;
  const c = state.counts;
  $("tabCount").textContent = c.tabs;
  $("winCount").textContent = c.windows > 1 ? ttI18n.windowsCount(c.windows) : "";
  $("dupeCount").textContent = c.dupes;
  $("dupeCount").classList.toggle("attention", c.dupes > 0);
  $("staleCount").textContent = c.staleNow;
  paintStaleAction(state.settings, c);

  $("dedupToggle").checked = !!state.settings.dedupAuto;
  $("archiveToggle").checked = state.settings.archiveAfter !== "off";
  $("groupToggle").checked = state.settings.autoGroup !== "off";
  paintGroupChildren(state.settings);
  $("groupsOnTopToggle").checked = !!state.settings.groupsOnTop;
  $("sortGroups").value = state.settings.sortGroups;
  $("sortTabs").value = state.settings.sortTabs;

  // Organize speaks the active engine: with smart grouping on, the button IS
  // Smart Organize (it falls back to site grouping by itself). "On" is the
  // engine's own smartUsable, not the setting - a switch pointing at a model
  // that was never downloaded promises AI the click cannot deliver.
  $("organizeBtn").textContent = state.smartUsable ? t("actSmartOrganize") : t("actOrganize");

  const warming = $("warming");
  if (state.smartProgress && state.smartProgress.total > 0) {
    warming.textContent = t("smartWorking", [state.smartProgress.done, state.smartProgress.total]);
    $("organizeBtn").disabled = true;
  } else {
    $("organizeBtn").disabled = false;
    if (!state.settled) warming.textContent = t("warmingNote");
    else warming.textContent = ""; // paused now speaks in the notice row
  }

  const undoRow = $("undoRow");
  if (state.lastBatch && state.lastBatch.count > 0) {
    undoRow.hidden = false;
    $("undoText").textContent = t("undoRowText", [state.lastBatch.count]);
  } else {
    undoRow.hidden = true;
  }
  // Why automation went quiet - and one click to take it back. Two overrides
  // retire a class for the session (testing dedup by re-opening looks exactly
  // like disagreeing with it), and a runaway trips the breaker into a pause.
  // Both were invisible: this row is the honest answer to "it stopped working".
  const noticeRow = $("noticeRow");
  if (state.paused) {
    noticeRow.hidden = false;
    $("noticeText").textContent = t("noticePaused");
  } else if (state.retired > 0) {
    noticeRow.hidden = false;
    $("noticeText").textContent = t("noticeRetired", [state.retired]);
  } else {
    noticeRow.hidden = true;
  }

  const undoOrgRow = $("undoOrgRow");
  if (state.lastOrganize && state.lastOrganize.gids.length > 0) {
    undoOrgRow.hidden = false;
    $("undoOrgText").textContent = t("undoOrgText", [state.lastOrganize.gids.length]);
  } else {
    undoOrgRow.hidden = true;
  }
  renderGroups();
}

// Two switches ride UNDER the grouping switch, because neither means anything
// while the engine places nothing: the AI axis ("by topic / by site" - flipping
// it renames Organize to Smart Organize in this very repaint) and the catch-all
// ("Other" collects whatever found no home). With grouping off they say so
// instead of pretending their state matters.
function paintGroupChildren(settings) {
  const on = settings.autoGroup !== "off";
  $("aiToggle").checked = settings.smartEngine !== "off";
  $("otherToggle").checked = !!settings.otherGroup;
  for (const [row, box] of [
    ["aiRow", "aiToggle"],
    ["otherRow", "otherToggle"],
  ]) {
    $(box).disabled = !on;
    $(row).classList.toggle("disabled", !on);
  }
}

// --- groups section: jump, fold, drag-reorder --------------------------------
// Dragging reorders the LIST LIVE under the cursor (the row follows the
// pointer, others give way); the drop commits the final order to the strip.

let dragGid = null;
let dragWindowId = null;
let dragDropped = false;

function groupRow(group) {
  const row = document.createElement("div");
  row.className = "group-row";
  row.dataset.gid = String(group.id);
  row.dataset.windowId = String(group.windowId);

  // Drag by the grip only: a row click means "jump to the group". Under an
  // active group sort the order is managed - dragging would just snap back,
  // so the grip disappears instead of lying. It keeps its slot while it does:
  // the rows must not slide sideways when the order mode changes.
  const managed = state && state.settings.sortGroups !== "off";
  const grip = document.createElement("span");
  grip.className = managed ? "grip off" : "grip";
  grip.draggable = !managed;
  grip.title = t("groupDragTitle");
  grip.addEventListener("click", (event) => event.stopPropagation());
  grip.addEventListener("dragstart", (event) => {
    event.stopPropagation();
    dragGid = group.id;
    dragWindowId = group.windowId;
    dragDropped = false;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setDragImage(row, 16, 15); // the whole row travels, not the grip
    row.classList.add("dragging");
    $("groupList").classList.add("drag-live");
  });
  grip.addEventListener("dragend", () => {
    row.classList.remove("dragging");
    $("groupList").classList.remove("drag-live");
    dragGid = null;
    dragWindowId = null;
    if (!dragDropped) refresh(); // dropped outside: snap the list back
  });
  row.appendChild(grip);

  const dot = document.createElement("span");
  dot.className = `dot gc-${group.color}`;
  row.appendChild(dot);

  const name = document.createElement("span");
  name.className = "name";
  name.textContent = group.title || t("groupUntitled");
  row.appendChild(name);

  // The user's lock: automation never removes tabs from a protected group.
  // Shown as a ring on the colour dot (no glyphs - words do the talking in
  // the hover actions); only OUR groups can carry it, and never "Other" -
  // the parking lot is a fallback, not a decision.
  const isProtected =
    state &&
    group.title &&
    state.settings.protectedGroups.includes(group.title.trim().slice(0, 40));
  if (isProtected) {
    row.classList.add("protected");
    row.title = t("groupProtectedTitle");
  }

  const count = document.createElement("span");
  count.className = "count";
  count.textContent = ttI18n.tabsCount(group.tabCount);
  row.appendChild(count);

  // Words, not glyphs: Fold/Unfold + Ungroup, shown on hover in the count's place.
  const actions = document.createElement("span");
  actions.className = "row-actions";
  const fold = document.createElement("button");
  fold.textContent = t(group.collapsed ? "groupExpand" : "groupCollapse");
  fold.addEventListener("click", (event) => {
    event.stopPropagation();
    send({ type: "ui:groupCollapse", gid: group.id, collapsed: !group.collapsed }).then(refresh);
  });
  actions.appendChild(fold);
  const ungroup = document.createElement("button");
  ungroup.textContent = t("groupUngroup");
  ungroup.addEventListener("click", (event) => {
    event.stopPropagation();
    send({ type: "ui:groupUngroup", gid: group.id }).then((r) => {
      setStatus(t("statusUngrouped", [r.ungrouped]));
      refresh();
    });
  });
  actions.appendChild(ungroup);
  // Bookmarks, in words: first save christens the folder, later saves update
  // it. Ours only, never "Other" (a parking lot is not a definition), and the
  // divergence dot marks a working set that drifted from its folder.
  if (group.bookmark && group.diverged) row.classList.add("bmk-diverged");
  if (state && state.bmk && state.bmk.on && group.ours && !group.other && group.title) {
    const bmkBtn = document.createElement("button");
    bmkBtn.textContent = t(group.bookmark ? "bmkUpdate" : "bmkSave");
    bmkBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      const clash =
        !group.bookmark &&
        (state.bmk.folders || []).some((f) => f.name === (group.title || "").trim());
      if (clash && !window.confirm(t("bmkReplaceConfirm", [group.title]))) return;
      bmkBtn.disabled = true;
      send({ type: "ui:bmk:save", gid: group.id }).then((r) => {
        setStatus(r && r.ok ? t("bmkSaved", [String(r.saved)]) : t("bmkFailed"));
        refresh();
      });
    });
    actions.appendChild(bmkBtn);
  }
  // The lock, in words. Ours only (a hand-made group is untouchable anyway)
  // and never on "Other" - protecting the parking lot would mean nothing.
  if (group.ours && !group.other && group.title) {
    const lock = document.createElement("button");
    lock.textContent = t(isProtected ? "groupUnprotect" : "groupProtect");
    lock.addEventListener("click", (event) => {
      event.stopPropagation();
      send({ type: "ui:protectGroup", title: group.title, on: !isProtected }).then((r) => {
        if (r && r.settings) state.settings = r.settings; // repaint from the answer
        refresh();
      });
    });
    actions.appendChild(lock);
  }
  // The parking lot earns one more word - the same verb as the big button,
  // scoped to this pile: sort it out NOW. It works in every mode (rules and
  // site buckets need no model); with AI on it also asks the strays whether
  // they form a topic together.
  if (group.other) {
    const review = document.createElement("button");
    review.textContent = t("groupReview");
    // A run in flight owns the engine: the same rule the big button lives by,
    // so the two never answer differently about whether now is a good time.
    review.disabled = !!(state && state.smartProgress && state.smartProgress.total > 0);
    review.addEventListener("click", (event) => {
      event.stopPropagation();
      review.disabled = true;
      send({ type: "ui:reviewOther", windowId: group.windowId }).then((r) => {
        setStatus(
          r && r.same
            ? t("statusReviewSame")
            : t("statusOrganized", [(r && r.grouped) || 0, (r && r.groupsCreated) || 0]),
        );
        refresh();
      });
    });
    actions.appendChild(review);
  }
  row.appendChild(actions);

  row.addEventListener("click", () => {
    send({ type: "ui:groupFocus", gid: group.id }); // sync dispatch; popup may die
  });

  return row;
}

// Live reorder: as the cursor moves over the list, the dragged row slots in
// where it would land - within its own window's cluster only.
function onListDragOver(event) {
  if (dragGid == null) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  const list = $("groupList");
  const dragging = list.querySelector(".group-row.dragging");
  if (!dragging) return;
  const siblings = [...list.querySelectorAll(".group-row:not(.dragging)")].filter(
    (r) => Number(r.dataset.windowId) === dragWindowId,
  );
  if (!siblings.length) return;
  let before = null;
  for (const row of siblings) {
    const rect = row.getBoundingClientRect();
    if (event.clientY < rect.top + rect.height / 2) {
      before = row;
      break;
    }
  }
  if (before) {
    if (before !== dragging.nextElementSibling) list.insertBefore(dragging, before);
  } else {
    const last = siblings[siblings.length - 1];
    if (dragging !== last.nextElementSibling && dragging.previousElementSibling !== last) {
      list.insertBefore(dragging, last.nextSibling);
    }
  }
}

function onListDrop(event) {
  if (dragGid == null) return;
  event.preventDefault();
  dragDropped = true;
  const windowId = dragWindowId;
  const gids = [...$("groupList").querySelectorAll(".group-row")]
    .filter((r) => Number(r.dataset.windowId) === windowId)
    .map((r) => Number(r.dataset.gid));
  send({ type: "ui:groupReorder", windowId, gids }).then(refresh);
}

function renderGroups() {
  const section = $("groupsSection");
  const groups = state.groups || [];
  section.hidden = groups.length === 0;
  if (groups.length) {
    $("groupsCount").textContent = groups.length;
    const list = $("groupList");
    if (list.querySelector(".group-row.dragging")) return; // never repaint mid-drag
    list.textContent = "";
    for (const group of groups) list.appendChild(groupRow(group));
  }
  renderBookmarkFolders();
}

// The definition folders under "TrueTabs": one row each - name, count, Open.
// Folders whose group is already live in this window read as that group's
// row above; the section lists them all anyway (opening is idempotent: an
// open twin is reused, never duplicated).
function renderBookmarkFolders() {
  const section = $("bmkSection");
  const bmk = state.bmk || { on: false, folders: [] };
  const folders = bmk.folders || [];
  section.hidden = !bmk.on || folders.length === 0;
  if (section.hidden) return;
  const list = $("bmkList");
  list.textContent = "";
  for (const f of folders) {
    const row = document.createElement("div");
    row.className = "group-row";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = f.name;
    row.appendChild(name);
    const count = document.createElement("span");
    count.className = "count";
    count.textContent = ttI18n.tabsCount(f.count);
    row.appendChild(count);
    const actions = document.createElement("span");
    actions.className = "row-actions";
    const open = document.createElement("button");
    open.textContent = t("bmkOpen");
    open.addEventListener("click", (event) => {
      event.stopPropagation();
      open.disabled = true;
      send({ type: "ui:bmk:open", name: f.name, windowId }).then((r) => {
        if (r && r.ok) {
          setStatus(
            r.cut > 0 ? t("bmkOpenedCut", [String(r.cut)]) : t("bmkOpened"),
          );
        } else {
          setStatus(t("bmkFailed"));
        }
        refresh();
      });
    });
    actions.appendChild(open);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

async function refresh() {
  const next = await send({ type: "ui:getState", windowId });
  if (next && next.settings) {
    state = next;
    state.bmk = next.settings.bookmarkGroups
      ? await send({ type: "ui:bmk:list" })
      : { on: false, folders: [] };
    render();
  }
}

// Action buttons: dispatch first, then refresh on the response promise.
function wireAction(id, message, report) {
  $(id).addEventListener("click", () => {
    const promise = send({ ...message, windowId }); // synchronous dispatch
    $(id).disabled = true;
    promise
      .then((result) => {
        setStatus(report(result));
        return refresh();
      })
      .finally(() => {
        $(id).disabled = false;
      });
  });
}

function wireToggle(id, key, valueOf) {
  $(id).addEventListener("change", (event) => {
    send({ type: "ui:setSetting", key, value: valueOf(event.target.checked) }).then(refresh);
  });
}

function initFooter() {
  const wire = (id, url) => {
    if (!url) {
      $(id).hidden = true;
    } else {
      $(id).addEventListener("click", () => chrome.tabs.create({ url }));
    }
  };
  $("archivePageBtn").addEventListener("click", () =>
    chrome.tabs.create({ url: chrome.runtime.getURL("archive.html") }),
  );
  wire("githubBtn", typeof TT_GITHUB_URL === "undefined" ? "" : TT_GITHUB_URL);
  wire("reviewBtn", typeof TT_REVIEW_URL === "undefined" ? "" : TT_REVIEW_URL);
  wire("donateBtn", typeof TT_PAYPAL_URL === "undefined" ? "" : TT_PAYPAL_URL);
  $("openOptions").addEventListener("click", (event) => {
    event.preventDefault();
    chrome.runtime.openOptionsPage();
  });
}

async function init() {
  const first = await send({ type: "ui:getState" });
  if (!first || !first.settings) throw new Error("engine did not respond");

  const win = await chrome.windows.getCurrent();
  windowId = win.id;

  initFooter();
  initOverlayScroll();
  $("groupList").addEventListener("dragover", onListDragOver);
  $("groupList").addEventListener("drop", onListDrop);
  $("organizeBtn").addEventListener("click", () => {
    const smart = state && state.settings.smartEngine !== "off";
    const promise = send({
      type: smart ? "ui:smartOrganize" : "ui:organizeNow",
      scope: "window",
      windowId,
    });
    $("organizeBtn").disabled = true;
    promise
      .then((r) => {
        setStatus(t("statusOrganized", [r.grouped, r.groupsCreated]));
        return refresh();
      })
      .finally(() => {
        $("organizeBtn").disabled = false;
      });
  });
  wireAction("sweepBtn", { type: "ui:sweepDupes", scope: "all" }, (r) =>
    t("statusSwept", [r.closed]),
  );
  wireAction("archiveNowBtn", { type: "ui:archiveStaleNow" }, (r) =>
    t("statusArchived", [r.archived]),
  );
  $("mergeBtn").addEventListener("click", () => {
    const promise = send({ type: "ui:mergeWindows", targetWindowId: windowId });
    $("mergeBtn").disabled = true;
    promise
      .then((r) => {
        setStatus(t("statusMerged", [r.moved]));
        return refresh();
      })
      .finally(() => {
        $("mergeBtn").disabled = false;
      });
  });
  $("undoBtn").addEventListener("click", () => {
    send({ type: "ui:undoLastBatch" }).then((r) => {
      setStatus(t("statusRestored", [r.restored]));
      refresh();
    });
  });
  $("resumeBtn").addEventListener("click", () => {
    send({ type: "ui:resumeAutomation" }).then(() => {
      setStatus(t("statusResumed"));
      refresh();
    });
  });
  $("undoOrgBtn").addEventListener("click", () => {
    send({ type: "ui:undoOrganize" }).then((r) => {
      setStatus(t("statusUngrouped", [r.ungrouped]));
      refresh();
    });
  });
  $("collapseAllBtn").addEventListener("click", () => {
    send({ type: "ui:groupsCollapseAll", collapsed: true }).then(refresh);
  });
  $("expandAllBtn").addEventListener("click", () => {
    send({ type: "ui:groupsCollapseAll", collapsed: false }).then(refresh);
  });
  // Ungroup all dissolves every group in every window - ask twice (TruePin's
  // "sure?" pill pattern): first click arms, second within 3s fires.
  $("ungroupAllBtn").addEventListener("click", () => {
    const btn = $("ungroupAllBtn");
    if (!btn.classList.contains("confirm")) {
      btn.classList.add("confirm");
      btn.textContent = t("ungroupAllConfirm");
      setTimeout(() => {
        btn.classList.remove("confirm");
        btn.textContent = t("ungroupAll");
      }, 3000);
      return;
    }
    btn.classList.remove("confirm");
    btn.textContent = t("ungroupAll");
    send({ type: "ui:groupsUngroupAll" }).then((r) => {
      setStatus(t("statusUngrouped", [r.ungrouped]));
      refresh();
    });
  });
  wireToggle("dedupToggle", "dedupAuto", (checked) => checked);
  // Both switches just state a fact; the engine owns what that implies for
  // its partner (pairGrouping) - a page must never re-implement that rule.
  $("groupToggle").addEventListener("change", (event) => {
    const value = !event.target.checked
      ? "off"
      : state && state.settings.smartEngine !== "off"
        ? "topic"
        : "site";
    send({ type: "ui:setSetting", key: "autoGroup", value }).then(refresh);
  });
  $("aiToggle").addEventListener("change", (event) => {
    const value = !event.target.checked
      ? "off"
      : state && state.byokKeySet
        ? "byok" // a key is already there: use what the user paid for
        : "builtin";
    send({ type: "ui:setSetting", key: "smartEngine", value }).then(refresh);
  });
  wireToggle("otherToggle", "otherGroup", (checked) => checked);
  wireToggle("groupsOnTopToggle", "groupsOnTop", (checked) => checked);
  $("archiveToggle").addEventListener("change", (event) => {
    send({
      type: "ui:setSetting",
      key: "archiveAfter",
      value: event.target.checked ? "24h" : "off",
    }).then(refresh);
  });
  // Order, where the order is: a change repaints the group list too - a
  // managed order retires the drag grips in the same frame.
  for (const key of ["sortGroups", "sortTabs"]) {
    $(key).addEventListener("change", (event) => {
      send({ type: "ui:setSetting", key, value: event.target.value }).then(refresh);
    });
  }

  await refresh();

  // Live refresh while the popup is open (counters land after our actions).
  chrome.storage.onChanged.addListener(() => {
    clearTimeout(init._debounce);
    init._debounce = setTimeout(refresh, 150);
  });
}

// Stage 1: paint everything storage already knows - toggles, the organize
// button's identity, today's archive counter, both undo rows, smart progress.
// Stored settings are normalized on write, so these are REAL values: the
// first painted frame is correct and nothing flips later. Counters that need
// the live tab world stay "-" until the engine answers - a fill, not a flip.
function localDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
    d.getDate(),
  ).padStart(2, "0")}`;
}

async function prePaint() {
  const [syncBag, localBag, sessionBag] = await Promise.all([
    chrome.storage.sync.get("settings"),
    chrome.storage.local.get(["counters", "lastBatch"]),
    chrome.storage.session.get(["lastOrganize", "smartProgress"]),
  ]);
  const s = ttSchema.normalizeSettings(syncBag.settings);
  applyTheme(s.theme);
  await ttI18n.init(s.language);
  localizeDom();

  $("dedupToggle").checked = !!s.dedupAuto;
  $("archiveToggle").checked = s.archiveAfter !== "off";
  $("groupToggle").checked = s.autoGroup !== "off";
  paintGroupChildren(s);
  $("groupsOnTopToggle").checked = !!s.groupsOnTop;
  $("sortGroups").value = s.sortGroups;
  $("sortTabs").value = s.sortTabs;
  $("organizeBtn").textContent =
    s.smartEngine !== "off" ? t("actSmartOrganize") : t("actOrganize");
  const counters = localBag.counters;
  const today = counters && counters.date === localDate(Date.now()) ? counters : null;
  paintStaleAction(s, today || {});
  if (localBag.lastBatch && localBag.lastBatch.count > 0) {
    $("undoRow").hidden = false;
    $("undoText").textContent = t("undoRowText", [localBag.lastBatch.count]);
  }
  const lastOrganize = sessionBag.lastOrganize;
  if (lastOrganize && lastOrganize.gids.length > 0) {
    $("undoOrgRow").hidden = false;
    $("undoOrgText").textContent = t("undoOrgText", [lastOrganize.gids.length]);
  }
  const progress = sessionBag.smartProgress;
  if (progress && progress.total > 0) {
    $("warming").textContent = t("smartWorking", [progress.done, progress.total]);
    $("organizeBtn").disabled = true;
  }
}

// Boot: stage 1 paints from storage and reveals; stage 2 talks to the engine
// (live counts, group list) - its failure shows a plain, localized notice on
// an otherwise fully painted page, never a blank or wrong-state skeleton.
async function boot() {
  try {
    await prePaint();
  } catch {
    await ttI18n.init("auto");
    localizeDom();
  } finally {
    document.body.classList.add("ready");
  }
  try {
    await init();
  } catch (err) {
    const down = $("engineDown");
    down.hidden = false;
    down.textContent = t("engineDownBody");
    console.error("TrueTabs popup init failed:", err);
  }
}

boot();
