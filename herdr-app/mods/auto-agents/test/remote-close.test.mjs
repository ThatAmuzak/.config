import assert from "node:assert/strict";
import test from "node:test";
import { planRemoteCloseActions } from "../remote-close.js";

function makeWorld(spaces, panes) {
  return { allSpaces: spaces, allPanes: panes };
}

test("closing the only pane of the only tab in a space uses space.close with confirmed: true", () => {
  const world = makeWorld(
    [{ id: "s1", tabs: [{ id: "t1" }] }],
    [{ pane: "p1", tab: "t1" }]
  );
  assert.deepEqual(planRemoteCloseActions(world, ["p1"]), [
    { cmd: "space.close", args: { id: "s1", confirmed: true } },
  ]);
});

test("closing the only pane of a tab when other tabs remain in the space uses tab.close with confirmed: true", () => {
  const world = makeWorld(
    [{ id: "s1", tabs: [{ id: "t1" }, { id: "t2" }] }],
    [
      { pane: "p1", tab: "t1" },
      { pane: "p2", tab: "t2" },
    ]
  );
  assert.deepEqual(planRemoteCloseActions(world, ["p1"]), [
    { cmd: "tab.close", args: { id: "t1", confirmed: true } },
  ]);
});

test("closing one pane in a multi-pane tab keeps using pane.close", () => {
  const world = makeWorld(
    [{ id: "s1", tabs: [{ id: "t1" }] }],
    [
      { pane: "p1", tab: "t1" },
      { pane: "p2", tab: "t1" },
    ]
  );
  assert.deepEqual(planRemoteCloseActions(world, ["p1"]), [
    { cmd: "pane.close", args: { pane: "p1" } },
  ]);
});

test("closing all remaining tabs in a space during the same reconcile pass collapses to one space.close", () => {
  const world = makeWorld(
    [{ id: "s1", tabs: [{ id: "t1" }, { id: "t2" }] }],
    [
      { pane: "p1", tab: "t1" },
      { pane: "p2", tab: "t2" },
    ]
  );
  assert.deepEqual(planRemoteCloseActions(world, ["p1", "p2"]), [
    { cmd: "space.close", args: { id: "s1", confirmed: true } },
  ]);
});

test("closing all panes of a multi-pane tab in a single-tab space collapses to one space.close", () => {
  const world = makeWorld(
    [{ id: "s1", tabs: [{ id: "t1" }] }],
    [
      { pane: "p1", tab: "t1" },
      { pane: "p2", tab: "t1" },
    ]
  );
  assert.deepEqual(planRemoteCloseActions(world, ["p1", "p2"]), [
    { cmd: "space.close", args: { id: "s1", confirmed: true } },
  ]);
});

test("closing all panes of a multi-pane tab in a multi-tab space collapses to one tab.close", () => {
  const world = makeWorld(
    [{ id: "s1", tabs: [{ id: "t1" }, { id: "t2" }] }],
    [
      { pane: "p1", tab: "t1" },
      { pane: "p2", tab: "t1" },
      { pane: "p3", tab: "t2" },
    ]
  );
  assert.deepEqual(planRemoteCloseActions(world, ["p1", "p2"]), [
    { cmd: "tab.close", args: { id: "t1", confirmed: true } },
  ]);
});

test("mixed pass deduplicates closed spaces, tabs, panes, duplicates, and unknown panes", () => {
  const world = makeWorld(
    [
      { id: "s1", tabs: [{ id: "t1" }, { id: "t2" }] },
      { id: "s2", tabs: [{ id: "t3" }, { id: "t4" }] },
    ],
    [
      { pane: "p1", tab: "t1" },
      { pane: "p2", tab: "t2" },
      { pane: "p3", tab: "t3" },
      { pane: "p4", tab: "t4" },
      { pane: "p5", tab: "t4" },
    ]
  );
  assert.deepEqual(planRemoteCloseActions(world, ["p1", "p2", "p1", "p3", "p4", "ghost"]), [
    { cmd: "space.close", args: { id: "s1", confirmed: true } },
    { cmd: "tab.close", args: { id: "t3", confirmed: true } },
    { cmd: "pane.close", args: { pane: "p4" } },
  ]);
});

test("missing space record falls back to tab.close with confirmed: true and empty input returns []", () => {
  assert.deepEqual(planRemoteCloseActions(makeWorld([], []), ["p1"]), []);
  const orphanTabWorld = makeWorld([], [{ pane: "p1", tab: "t1" }]);
  assert.deepEqual(planRemoteCloseActions(orphanTabWorld, ["p1"]), [
    { cmd: "tab.close", args: { id: "t1", confirmed: true } },
  ]);
});
