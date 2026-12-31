import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, hc, exec, run, shared, setShared, setAgentOrder, window, layoutOptions } from "herdr";

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
const KELPIE_MOD = "kelpie";
const KELPIE_ICON_PATH = "mods/kelpie/assets/kelpie.png";
const SHARED_KELPIE_PANES_KEY = "kelpie.panes";
const SHARED_KELPIE_SESSIONS_KEY = "kelpie.sessions";
const SHARED_DAEMON_SUBAGENTS_KEY = "auto-agents.daemonSubagents";
const SHARED_KEEP_OPEN_KEY = "auto-agents.keepOpenSessions";
const AGENTS_TAB_RE = /^Agents(?: (\d+))?$/;
const AGENTS_TAB_PREFIX = "tbagt";
const MAX_PANES_PER_TAB = 4;
export const groupedBySpace = () => shared("agents.sort") === "grouped";

function isAgentsTab(tab) {
  if (!tab) return false;
  if (AGENTS_TAB_RE.test(tab.name ?? "")) return true;
  return typeof tab.id === "string" && tab.id.startsWith(AGENTS_TAB_PREFIX);
}

function nextAgentsTabName(space) {
  const used = new Set(
    (space?.tabs ?? [])
      .map(t => t.name)
      .filter(n => AGENTS_TAB_RE.test(n ?? ""))
  );
  if (!used.has("Agents")) return "Agents";
  let n = 2;
  while (used.has(`Agents ${n}`)) n += 1;
  return `Agents ${n}`;
}

function parseJsonOutput(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(raw.trim());
  } catch {
    return null;
  }
}

function parkedDaemonSubagents(kelpieDone = null, liveKelpieAddrs = null) {
  // Always read shared() during render so GPUI subscribes reactively to updates.
  const raw = shared(SHARED_DAEMON_SUBAGENTS_KEY);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const liveIds = liveKelpieAddrs ?? new Set();
  const out = [];
  for (const [key, s] of Object.entries(raw)) {
    if (!s || typeof s !== "object") continue;
    const address = String(s.id || key || "").trim();
    if (!address || liveIds.has(address)) continue;
    const harness = String(s.harness || "").trim().toLowerCase();
    const programName = kelpieHarnessName(harness);
    const status = normalizeKelpieStatus(s.status, address, false, kelpieDone);
    out.push({
      address,
      pane: null,
      name: s.sessionName || s.template || programName || address,
      template: s.template || null,
      program: {
        key: harness ? `kelpie-${harness}` : "kelpie",
        name: programName,
        icon: KELPIE_ICON_PATH,
        tint: false,
        agent: true,
      },
      status,
      state: "live",
      parent: s.parent || null,
      harness,
      cwd: s.cwd || "",
      space: s.space || "",
      isKelpie: true,
      isParkedDaemon: true,
    });
  }
  return out;
}

function kelpieHarnessName(harness) {
  const h = String(harness || "").trim().toLowerCase();
  if (h === "agy") return "Kelpie-Agy";
  if (h === "pi") return "Kelpie-Pi";
  if (h === "opencode") return "Kelpie-OpenCode";
  return "Kelpie";
}

function normalizeKelpieStatus(rawStatus, address, focusedPane, kelpieDone) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "working" || s === "starting" || s === "connecting" || s === "reconnecting") return "working";
  if (s === "blocked" || s === "error") return "blocked";
  if (s === "done") return "done";
  if (kelpieDone?.has(address) && !focusedPane) return "done";
  return "idle";
}

function readKelpiePins() {
  try {
    const raw = JSON.parse(localStorage.getItem("kelpie.pinned") ?? "{}");
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

function saveKelpiePins(pins) {
  localStorage.setItem("kelpie.pinned", JSON.stringify(pins));
}

export function kelpieAgents(kelpieDone = null) {
  const allPanes = panes();
  const kelpiePanes = allPanes.filter(p => p.mod === KELPIE_MOD);
  if (!kelpiePanes.length) return [];

  const metaMap = shared(SHARED_KELPIE_PANES_KEY);
  const sessMap = shared(SHARED_KELPIE_SESSIONS_KEY);
  const pins = readKelpiePins();
  const tabLoc = new Map();
  for (const sp of spaces()) {
    const tabs = sp.tabs ?? [];
    for (let i = 0; i < tabs.length; i += 1) {
      tabLoc.set(tabs[i].id, {
        space: sp.id,
        space_name: sp.name || "",
        tab_name: tabs[i].name || "",
        tab_index: i,
      });
    }
  }

  const byAddress = new Map();
  for (const p of kelpiePanes) {
    const meta = metaMap && typeof metaMap === "object" ? metaMap[p.pane] : null;
    const sess = sessMap && typeof sessMap === "object" ? sessMap[p.pane] : null;
    const harness = String(meta?.harness || sess?.harness || "").trim().toLowerCase();
    const programName = kelpieHarnessName(harness);
    const address = String(meta?.sessionId || sess?.sessionId || `kelpie:${p.pane}`);
    const loc = tabLoc.get(p.tab);
    const status = normalizeKelpieStatus(meta?.status, address, Boolean(p.focused), kelpieDone);
    const entry = {
      address,
      pane: p.pane,
      space: loc?.space ?? "",
      space_name: loc?.space_name ?? "",
      tab: p.tab,
      tab_index: loc?.tab_index ?? 0,
      tab_name: loc?.tab_name ?? "",
      focused: Boolean(p.focused),
      status,
      since: null,
      app: harness ? `kelpie-${harness}` : "kelpie",
      program: {
        key: harness ? `kelpie-${harness}` : "kelpie",
        name: programName,
        icon: KELPIE_ICON_PATH,
        tint: false,
        agent: true,
      },
      title: meta?.sessionName || p.name || programName,
      pane_name: p.name || null,
      seq: Number(meta?.updatedAt || sess?.updatedAt || 0),
      pinned: Boolean(pins[address]),
      parent: meta?.parent || null,
      isSubagent: Boolean(meta?.isSubagent),
      isKelpie: true,
    };
    const prev = byAddress.get(address);
    if (!prev || (!prev.focused && entry.focused) || entry.seq > prev.seq) {
      byAddress.set(address, entry);
    }
  }
  return [...byAddress.values()];
}

export function allAgents(kelpieDone = null) {
  return [...agents(), ...kelpieAgents(kelpieDone)];
}

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function labelsFor(list) {
  const leads = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    let label;
    if (a.isKelpie) {
      const hasCustomTab = Boolean(tab?.named && tab.name && !/^\d+$/.test(tab.name) && tab.name !== a.program?.name);
      const rawTitle = String(a.title ?? "").trim();
      label = (!many && hasCustomTab && (!rawTitle || rawTitle === a.program?.name))
        ? tab.name
        : (rawTitle || (hasCustomTab ? tab.name : a.program?.name) || "");
    } else {
      const lead = many ? a : leads.get(a.tab);
      const program = lead?.program?.name;
      const live = clean(lead?.title);
      const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
      const telling = live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
      label = tab ? ((tab.name === program || !tab.named || many) && telling ? live : tab.name) : a.title || a.program?.name || "";
    }
    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([a.space_name, detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) entry.detail = entry.label;
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).rounded(3).flex_none();
}

function mark(t, status, compact = false) {
  if (status === "blocked") return h_flex().h(18).px(compact ? 4 : 6).flex_none().items_center().justify_center().rounded(5)
    .bg(t.blocked + "26").text_color(t.blocked).text_size(10.5).font_semibold().child(compact ? "!" : "Needs you");
  const slot = h_flex().w(14).flex_none().items_center().justify_center();
  if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
  const dot = div().size(7).rounded_full();
  if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
  return status === "done" ? slot.child(dot.bg(t.done)) : slot;
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose. Read fresh
// each time: several copies of this mod share the store, and none may write over another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = true;
    this.folded = new Set();
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    this.kelpieDone = new Set();
    this.kelpiePrev = new Map();
    this.openingSubagents = new Set();
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    if (persist) cx.timer.every(30000, cx => { if (window()?.visible && allAgents(this.kelpieDone).length) cx.notify(); });
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    if (agent.isKelpie) {
      const pins = readKelpiePins();
      if (pins[agent.address]) delete pins[agent.address];
      else pins[agent.address] = true;
      saveKelpiePins(pins);
      this.hovered = null;
      cx.notify();
      return;
    }
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  row(t, a, { label, detail }, members, now, byPriority, folded, forced) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - this.changed[a.address].at);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, 15, t);
    const full = byPriority || a.pinned;
    const title = full ? a.space_name || label : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    return h_flex().id(`agent-${a.address}`).h(30).px(8).gap(7).rounded(7).flex_none().items_center()
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip([a.space_name, a.isKelpie ? a.program?.name : null, detail && detail !== a.program?.name ? detail : null, machine].filter(Boolean).join(" · "))
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => {
        run("pane.focus", { pane: a.pane });
        if (a.isKelpie) run("kelpie.focus");
      })
      .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(full && detail ? 112 : 200).truncate().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(title))
        .when(full && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(this.hovered === a.address, el => el.child(
        div().id(`pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(13))))
      .when(this.hovered !== a.address, el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration)))
      .child(mark(t, a.status, byPriority && !a.pinned));
  }

  openParkedSubagent(k, cx) {
    const sid = k?.address;
    if (!sid || this.openingSubagents.has(sid)) return;

    // Guard against stale parked state or rapid clicks if a live kelpie pane already exists.
    const allPanes = panes();
    const metaMap = shared(SHARED_KELPIE_PANES_KEY);
    const sessMap = shared(SHARED_KELPIE_SESSIONS_KEY);
    const existing = allPanes.find(p => {
      if (p.mod !== KELPIE_MOD) return false;
      const meta = metaMap && typeof metaMap === "object" ? metaMap[p.pane] : null;
      const sess = sessMap && typeof sessMap === "object" ? sessMap[p.pane] : null;
      return (meta?.sessionId || sess?.sessionId) === sid;
    });
    if (existing) {
      run("pane.focus", { pane: existing.pane });
      run("kelpie.focus");
      return;
    }

    this.openingSubagents.add(sid);
    const prevKeepRaw = shared(SHARED_KEEP_OPEN_KEY);
    const nextKeep = prevKeepRaw && typeof prevKeepRaw === "object" && !Array.isArray(prevKeepRaw)
      ? { ...prevKeepRaw }
      : {};
    nextKeep[sid] = Date.now();
    setShared(SHARED_KEEP_OPEN_KEY, nextKeep);

    cx.spawn(async taskCx => {
      let opened = false;
      try {
        const allSpaces = spaces().filter(sp => !sp.machine);
        const spaceById = new Map(allSpaces.map(sp => [sp.id, sp]));
        let spaceId = k.space && spaceById.has(k.space) ? k.space : null;
        if (!spaceId) {
          spaceId = allSpaces.find(sp => sp.active)?.id ?? allSpaces[0]?.id ?? null;
        }
        const space = spaceId ? spaceById.get(spaceId) : null;
        if (!spaceId || !space) return;

        let targetTabId = null;
        let anchorPaneId = null;
        for (const tab of space.tabs ?? []) {
          if (!isAgentsTab(tab)) continue;
          const tabPanes = allPanes.filter(p => p.tab === tab.id);
          if (tabPanes.length > 0 && tabPanes.length < MAX_PANES_PER_TAB) {
            targetTabId = tab.id;
            anchorPaneId = tabPanes.length === 3 ? tabPanes[0].pane : tabPanes[tabPanes.length - 1].pane;
            break;
          }
        }

        const modProps = {
          sessionId: sid,
          harness: k.harness || "pi",
          cwd: k.cwd || "",
          name: k.name || sid,
          space: spaceId,
          isSubagent: true,
          ...(k.parent ? { parent: k.parent } : {}),
        };

        const execRes = targetTabId && anchorPaneId
          ? await exec(
              "herdr-app",
              [
                "do",
                "pane.split",
                JSON.stringify({ direction: "right", pane: anchorPaneId, mod: KELPIE_MOD, props: modProps }),
              ],
              { timeout: 5000 }
            )
          : await exec(
              "herdr-app",
              [
                "do",
                "tab.new",
                JSON.stringify({ name: nextAgentsTabName(space), space: spaceId, mod: KELPIE_MOD, props: modProps, focus: true }),
              ],
              { timeout: 5000 }
            );

        if (execRes.code !== 0) return;
        const result = parseJsonOutput(execRes.stdout);
        const paneId = result?.pane || null;
        if (!paneId) return;
        opened = true;
        run("pane.focus", { pane: paneId });
        run("kelpie.focus");
      } finally {
        if (!opened) {
          const curRaw = shared(SHARED_KEEP_OPEN_KEY);
          if (curRaw && typeof curRaw === "object" && sid in curRaw) {
            const cleaned = { ...curRaw };
            delete cleaned[sid];
            setShared(SHARED_KEEP_OPEN_KEY, cleaned);
          }
        }
        this.openingSubagents.delete(sid);
        taskCx.notify();
      }
    });
  }

  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority) {
    const pic = appIcon(k.program, 14, t);
    return h_flex().id(`helper-${parent}-${k.address}`).h(26).pl(28).pr(8).rounded(7).flex_none().items_center()
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click((_e, cx) => {
        if (k.isKelpie && k.pane) {
          run("pane.focus", { pane: k.pane });
          run("kelpie.focus");
        } else if (k.isParkedDaemon) {
          this.openParkedSubagent(k, cx);
        } else {
          run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address });
        }
      })
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, byPriority));
  }

  syncKelpieDone(kelpieList) {
    const live = new Set();
    for (const a of kelpieList) {
      live.add(a.address);
      const prev = this.kelpiePrev.get(a.address);
      if (a.focused || a.status === "working" || a.status === "blocked") {
        this.kelpieDone.delete(a.address);
      } else if (prev === "working" && a.status === "idle" && !a.focused) {
        this.kelpieDone.add(a.address);
        a.status = "done";
      }
      this.kelpiePrev.set(a.address, a.status);
    }
    for (const addr of [...this.kelpiePrev.keys()]) {
      if (!live.has(addr)) {
        this.kelpiePrev.delete(addr);
        this.kelpieDone.delete(addr);
      }
    }
  }

  rows(t, rail) {
    const all = terminals();
    if (this.persist) this.restorePins(all);
    const kelpieList = kelpieAgents(this.kelpieDone);
    this.syncKelpieDone(kelpieList);
    const nativeList = agents().map(agent => {
      const request = this.pendingPins.get(agent.address);
      if (!request?.visible) return agent;
      if (request.accepted && agent.pinned === request.pinned) {
        this.pendingPins.delete(agent.address);
        return agent;
      }
      return { ...agent, pinned: request.pinned };
    });
    const list = [...nativeList, ...kelpieList];
    const listed = new Map(list.map(a => [a.address, a.status]));
    const kelpieByPane = new Map(kelpieList.map(a => [a.pane, a]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    for (const k of kelpieList) {
      if (!k.parent || !listed.has(k.parent)) continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push({
        address: k.address,
        pane: k.pane,
        name: k.title,
        template: null,
        program: k.program,
        status: k.status,
        state: "live",
        isKelpie: true,
      });
    }
    const liveKelpieAddrs = new Set(kelpieList.map(a => a.address));
    const parkedList = parkedDaemonSubagents(this.kelpieDone, liveKelpieAddrs);
    const parkedIds = new Set(parkedList.map(k => k.address));
    for (const k of parkedList) {
      if (!k.parent || (!listed.has(k.parent) && !parkedIds.has(k.parent))) continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(list, now);
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => ({ agent: a, state: status(a) }));
    const byPriority = !groupedBySpace();
    if (byPriority) top.sort((a, b) => urgency(b.state) - urgency(a.state)
      || this.changed[b.agent.address].at - this.changed[a.agent.address].at
      || b.agent.seq - a.agent.seq);
    const pinned = top.filter(item => item.agent.pinned);
    const rest = top.filter(item => !item.agent.pinned);

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.filter(({ agent }) => !agent.isKelpie).map(({ agent }) => agent.address));
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) return ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
      .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
      .tooltip(`${a.space_name} · ${a.isKelpie ? a.program?.name || a.title : a.tab_name}`)
      .on_click(() => {
        run("pane.focus", { pane: a.pane });
        if (a.isKelpie) run("kelpie.focus");
      })
      .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
      .child(mark(t, a.status, true))));

    const titles = labelsFor(ordered.map(({ agent }) => agent));
    const focusInfo = focused();
    const shown = focusInfo?.agent ?? (focusInfo?.pane ? (kelpieByPane.get(focusInfo.pane)?.address ?? null) : null);
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    for (const item of rest) {
      const { agent, state } = item;
      const section = state ?? "idle";
      const id = byPriority ? `status-${section}` : `space-${agent.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(item);
      else groups.push({ id, label: byPriority ? sections[section] : agent.space_name, members: [item], state: byPriority ? section : null });
    }
    return groups.flatMap(({ id, label, members, state }) => {
      const idle = state === "idle";
      const open = idle ? true : !this.folded.has(id);
      const top = members.reduce((top, { agent }) => urgency(agent.status) > urgency(top) ? agent.status : top, null);
      const header = h_flex().id(`agent-section-${id}`).mt(4).h(26).px(8).gap(7).flex_none().items_center().text_size(11.5)
        .text_color(idle ? t.muted : t[state] ?? t.dim).child(div().font_medium().truncate().child(label))
        .when(byPriority || !open, el => el.child(div().text_color(t.dim).child(String(members.length))))
        .rounded(7)
        .when(!idle, el => el.hover(s => s.bg(t.hover)).cursor_pointer()
          .on_click((_e, cx) => {
            if (open) this.folded.add(id);
            else this.folded.delete(id);
            cx.notify();
          }))
        .child(div().flex_1())
        .when(!open && !byPriority && top && top !== "idle", el => el.child(mark(t, top, true)))
        .when(!open, el => el.child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim)));
      const choices = helperChoices();
      return [header, ...(open ? members.flatMap(({ agent: a }) => {
        const kids = helpers.get(a.address);
        const forced = kids.some(k => k.status === "blocked");
        // Until the person chooses, the layout's option decides; a helper that needs you always shows.
        const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
        return [this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced),
          ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority)))];
      }) : [])];
    });
  }
}
