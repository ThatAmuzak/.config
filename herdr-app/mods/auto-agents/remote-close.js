/**
 * Plans deduplicated Herdr close commands for a set of panes being closed due to
 * external/remote session closure.
 *
 * Rules:
 * - If a pane is not the only live pane in its tab, emit `pane.close`.
 * - If all live panes in a tab are being closed in this pass:
 *   - If all tabs in that tab's space are also being closed in this pass, emit
 *     `space.close { id, confirmed: true }` once instead of closing individual tabs/panes.
 *   - Otherwise emit `tab.close { id, confirmed: true }` once instead of `pane.close`.
 *
 * @param {{
 *   allSpaces?: Array<{ id: string, tabs?: Array<{ id: string }> }>,
 *   allPanes?: Array<{ pane: string, tab: string }>,
 *   spaceById?: Map<string, { id: string, tabs?: Array<{ id: string }> }>,
 *   tabSpace?: Map<string, string>,
 *   livePaneIds?: Set<string>,
 *   paneById?: Map<string, { pane: string, tab: string }>,
 *   panesByTab?: Map<string, Array<{ pane: string, tab: string }>>,
 * }} world
 * @param {Iterable<string>} targetPaneIds
 * @returns {Array<{ cmd: "space.close" | "tab.close" | "pane.close", args: Record<string, any> }>}
 */
export function planRemoteCloseActions(world, targetPaneIds) {
  if (!world || !targetPaneIds) return [];

  const spaceById =
    world.spaceById instanceof Map
      ? world.spaceById
      : new Map((world.allSpaces ?? []).map((s) => [s.id, s]));

  const tabSpace =
    world.tabSpace instanceof Map
      ? world.tabSpace
      : (() => {
          const map = new Map();
          for (const s of spaceById.values()) {
            for (const tab of s?.tabs ?? []) {
              if (tab?.id) map.set(tab.id, s.id);
            }
          }
          return map;
        })();

  const paneById =
    world.paneById instanceof Map
      ? world.paneById
      : new Map((world.allPanes ?? []).map((p) => [p.pane, p]));

  const livePaneIds =
    world.livePaneIds instanceof Set
      ? world.livePaneIds
      : new Set(paneById.keys());

  const panesByTab =
    world.panesByTab instanceof Map
      ? world.panesByTab
      : (() => {
          const map = new Map();
          for (const p of paneById.values()) {
            if (!p?.tab) continue;
            if (!map.has(p.tab)) map.set(p.tab, []);
            map.get(p.tab).push(p);
          }
          return map;
        })();

  const panesToClose = [];
  const panesToCloseSet = new Set();
  for (const paneId of targetPaneIds) {
    if (!paneId || panesToCloseSet.has(paneId) || !livePaneIds.has(paneId)) continue;
    panesToCloseSet.add(paneId);
    panesToClose.push(paneId);
  }
  if (panesToClose.length === 0) return [];

  const affectedTabs = new Set();
  for (const paneId of panesToClose) {
    const tabId = paneById.get(paneId)?.tab;
    if (tabId) affectedTabs.add(tabId);
  }

  const tabsToClose = new Set();
  for (const tabId of affectedTabs) {
    const tabPanes = (panesByTab.get(tabId) ?? []).filter((p) => livePaneIds.has(p.pane));
    if (tabPanes.length > 0 && tabPanes.every((p) => panesToCloseSet.has(p.pane))) {
      tabsToClose.add(tabId);
    }
  }

  const affectedSpaces = new Set();
  for (const tabId of tabsToClose) {
    const spaceId = tabSpace.get(tabId);
    if (spaceId) affectedSpaces.add(spaceId);
  }

  const spacesToClose = new Set();
  for (const spaceId of affectedSpaces) {
    const space = spaceById.get(spaceId);
    const tabs = space?.tabs ?? [];
    if (tabs.length > 0 && tabs.every((t) => tabsToClose.has(t.id))) {
      spacesToClose.add(spaceId);
    }
  }

  const actions = [];
  const closedSpaces = new Set();
  const closedTabs = new Set();
  const closedPanes = new Set();

  for (const spaceId of spacesToClose) {
    if (closedSpaces.has(spaceId)) continue;
    closedSpaces.add(spaceId);
    actions.push({ cmd: "space.close", args: { id: spaceId, confirmed: true } });
    const space = spaceById.get(spaceId);
    for (const tab of space?.tabs ?? []) {
      if (!tab?.id) continue;
      closedTabs.add(tab.id);
      for (const p of panesByTab.get(tab.id) ?? []) {
        if (p?.pane) closedPanes.add(p.pane);
      }
    }
  }

  for (const tabId of tabsToClose) {
    const spaceId = tabSpace.get(tabId);
    if (closedTabs.has(tabId) || (spaceId && closedSpaces.has(spaceId))) continue;
    closedTabs.add(tabId);
    actions.push({ cmd: "tab.close", args: { id: tabId, confirmed: true } });
    for (const p of panesByTab.get(tabId) ?? []) {
      if (p?.pane) closedPanes.add(p.pane);
    }
  }

  for (const paneId of panesToClose) {
    if (closedPanes.has(paneId)) continue;
    const tabId = paneById.get(paneId)?.tab;
    const spaceId = tabId ? tabSpace.get(tabId) : null;
    if ((tabId && closedTabs.has(tabId)) || (spaceId && closedSpaces.has(spaceId))) continue;
    closedPanes.add(paneId);
    actions.push({ cmd: "pane.close", args: { pane: paneId } });
  }

  return actions;
}
