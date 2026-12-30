// @ts-check
// The GitHub App's webhook: whether it is working, the URL and secret to give the App, the events it sends, its last
// delivery and the last look for ones that were missed. A delivery tells every open page to read GitHub again, so a
// job starting or a release finishing shows at once.
import { listFilters } from "./ui/filters.js";
import { confirmAction } from "./ui/confirm.js";
import { block, factList, hero } from "./ui/detail.js";
import { api, following, readGroup, start } from "./lib/api.js";
import { $, actionButton, badge, bone, button, copyField, copyText, copyValue, el, externalLink, relativeEl, show } from "./ui/elements.js";
import { contextMenu } from "./ui/menu.js";
import { notify } from "./ui/notify.js";
import { repositoryLink } from "./ui/repositories.js";

/** @type {{ badge: { label: string, tone: string }, events: string[], secret: string | null, delivery: { at: string, event: string, repository: string | null } | null, catchUp: { at: string, found: string } | null }} */
let webhook;
/**
 * Which events the App sends and where on GitHub to turn on the rest, or why GitHub could not be asked. Null until it has answered.
 * @type {{ events: { name: string, badge: { label: string, tone: string }, late: string | null }[], settingsUrl: string } | { error: string } | null}
 */
let subscribed = null;

function render() {
  const on = webhook.secret !== null;
  $("webhook-off").hidden = on;
  $("webhook").hidden = !on;
  $("new-secret").hidden = $("turn-off").hidden = !on;
  if (!on) return;
  const { delivery } = webhook;
  show($("w-hero"), [delivery], () =>
    hero(
      "Last delivery",
      delivery ? relativeEl(delivery.at) : "None yet",
      delivery ? [delivery.event, ...(delivery.repository ? [" from ", repositoryLink(delivery.repository)] : [])] : "Give the GitHub App this URL and secret",
      { off: !delivery },
    ),
  );
  show($("w-facts"), [webhook.secret, webhook.badge, webhook.catchUp], () => {
    const { facts, fact } = factList();
    fact("Status", [badge(webhook.badge)]);
    if (webhook.catchUp) fact("Last catch-up", [relativeEl(webhook.catchUp.at), el("span", webhook.catchUp.found, "sub")]);
    fact("Content type", [el("code", "application/json")]);
    fact("Payload URL", [copyField("Payload URL", `${location.origin}${first.path}`)], "wide");
    fact("Secret", [copyField("Secret", webhook.secret ?? "", { masked: true })], "wide");
    return [facts];
  });
  show($("w-events"), subscribed, () => {
    const checked = subscribed && "events" in subscribed ? subscribed : null;
    const error = subscribed && "error" in subscribed ? subscribed.error : null;
    const rows = el("ol", undefined, "rows");
    rows.ariaBusy = String(!subscribed);
    rows.append(...webhook.events.map((name, i) => {
      const event = checked?.events[i];
      const label = el("span", name);
      if (event?.late) label.append(el("span", event.late, "sub"));
      const state = el("span");
      state.append(...(event ? [badge(event.badge)] : error ? [] : [bone("w1")]));
      const li = el("li");
      li.append(label, state);
      return li;
    }));
    const missing = checked?.events.some((e) => e.late);
    return [
      ...block("Events", missing ? externalLink(checked?.settingsUrl ?? "", "Turn on in the App's settings") : undefined).children,
      ...(error ? [el("p", error, "muted small")] : []),
      rows,
    ];
  });
}

const eventReads = readGroup();

/** Ask GitHub which events the App sends. The page stands without the answer. @param {import("./lib/api.js").FullRead | null} [read] */
async function checkEvents(read = null) {
  if (webhook.secret === null) return;
  eventReads.cancel();
  const result = await eventReads.get("/api/webhook/events", read).catch((err) => ({ error: err.message }));
  if (result === null || webhook.secret === null) return;
  subscribed = result;
  render();
}

/** Make the first secret, or replace the one GitHub has, after asking. */
async function newSecret() {
  if (webhook.secret && !(await confirmAction({ title: "Make a new secret?", body: "Deliveries signed with the current one are refused until the App's webhook has the new one.", action: "Make secret", danger: true }))) return;
  eventReads.cancel();
  webhook = await api("POST", "/api/webhook");
  subscribed = null;
  render();
  notify("Give the GitHub App's webhook this secret");
  await checkEvents();
}

async function turnOff() {
  if (!(await confirmAction({ title: "Turn off the webhook?", body: "Its secret is deleted and deliveries are refused. GitHub is checked every minute instead.", action: "Turn off", danger: true }))) return;
  eventReads.cancel();
  webhook = await api("DELETE", "/api/webhook");
  eventReads.cancel();
  subscribed = null;
  render();
  notify("Webhook off");
}

// A delivery says nothing of what the App is subscribed to; someone coming back from its settings may have changed that.
const first = start(following(async (changes, _fresh, read = null) => {
  if (changes?.every(c => c.resource === "poll")) {
    await refreshRelay?.(undefined, true);
    return !!refreshRelay;
  }
  webhook = await api("GET", "/api/webhook", undefined, { read });
  if (webhook.secret === null) {
    eventReads.cancel();
    subscribed = null;
  }
  render();
  if (!changes) await Promise.all([checkEvents(read), refreshRelay?.(undefined, false, read)]);
  return !!refreshRelay;
}, () => !!refreshRelay));
const refreshRelay = first.relay ? relayPanel() : null;
webhook = first.webhook;
let actionRun = 0;
let actionBusy = false;
/** @type {HTMLButtonElement[]} */
const actionButtons = [];
const resetAction = () => {
  if (!actionBusy) return;
  actionRun++;
  actionBusy = false;
  for (const b of actionButtons) {
    b.disabled = false;
    b.removeAttribute("aria-busy");
  }
};
window.addEventListener("pagehide", resetAction);

/** Run one webhook mutation at a time, keeping every webhook action button disabled while it settles. @param {() => Promise<void>} action */
async function runAction(action) {
  if (actionBusy) return;
  const run = ++actionRun;
  actionBusy = true;
  for (const b of actionButtons) b.disabled = true;
  try {
    await action();
  } catch (err) {
    if (run === actionRun) throw err;
  } finally {
    if (run === actionRun) resetAction();
    else if (actionBusy) queueMicrotask(() => { if (actionBusy) for (const b of actionButtons) b.disabled = true; });
  }
}

/** Shared action descriptors used for both the page's icon buttons (`actionButton`) and its context menu (`contextMenu`). @returns {import("./ui/elements.js").Action} */
function newSecretAction() {
  return {
    label: "Make a new secret…",
    icon: "rotate-ccw",
    danger: true,
    disabled: actionBusy,
    run: () => runAction(newSecret),
  };
}

/** @returns {import("./ui/elements.js").Action} */
function turnOffAction() {
  return {
    label: "Turn off",
    icon: "ban",
    danger: true,
    disabled: actionBusy,
    run: () => runAction(turnOff),
  };
}

/** Copy one of the webhook's read-only fields through its existing input so no secret is written elsewhere. @param {string} label @param {string} inputLabel */
async function copyWebhookField(label, inputLabel) {
  if (!webhook || webhook.secret === null) throw new Error("No webhook is set up");
  const input = /** @type {HTMLInputElement | null} */ ($("w-facts").querySelector(`input[aria-label="${inputLabel}"]`));
  if (!input || !(await copyValue(input))) throw new Error("Could not copy. Select it and copy it by hand.");
  notify(`Copied the ${label}`);
}

/** @returns {import("./ui/menu.js").ActionGroup[]} */
function webhookMenuGroups() {
  if (!webhook || webhook.secret === null) return [];
  return [
    [
      { label: "Copy payload URL", icon: "copy", run: () => copyWebhookField("payload url", "Payload URL") },
      { label: "Copy secret", icon: "copy", run: () => copyWebhookField("secret", "Secret") },
    ],
    [newSecretAction()],
  ];
}

const turnOffButton = /** @type {HTMLButtonElement} */ (actionButton(turnOffAction()));
turnOffButton.id = "turn-off";
turnOffButton.hidden = true;
const newSecretButton = /** @type {HTMLButtonElement} */ (actionButton(newSecretAction()));
newSecretButton.id = "new-secret";
newSecretButton.hidden = true;
$("webhook-heading").after(turnOffButton, newSecretButton);
const emptySecretButton = /** @type {HTMLButtonElement} */ (actionButton(
  { ...newSecretAction(), label: "Make a secret", icon: "plus", danger: false },
  "primary",
));
emptySecretButton.dataset.newSecret = "";
$("webhook-off").append(emptySecretButton);
actionButtons.push(turnOffButton, newSecretButton, emptySecretButton);
contextMenu($("webhook"), webhookMenuGroups);
render();
void checkEvents();

/** @typedef {NonNullable<ReturnType<typeof import("../src/projection").relayView>["queue"]>} Queue */
function relayPanel() {
  const root = $("w-relay");
  root.hidden = false;
  const stats = $("relay-stats");
  const list = $("relay-failures");
  const tools = $("relay-tools");
  /** @type {Queue["failures"]} */
  let failures = [];
  let more = false;
  let pages = 1;
  let loading = false;
  let revision = 0;
  const filters = listFilters({
    name: "relay", label: "Filter failed deliveries", mount: tools,
    fields: [
      { key: "source", kind: "select", label: "Repository or app", any: "All sources" },
      { key: "q", kind: "search", label: "Search", placeholder: "Delivery ID or reason" },
    ],
    onChange: draw,
  });
  tools.prepend(button("Refresh Relay", "refresh-cw", () => load(), "quiet"));
  stats.append(bone("w1"));

  function draw() {
    const rows = el("ol", undefined, "rows");
    for (const { deliveryId, generation, source, reason } of failures) {
      if (filters.values.source && filters.values.source !== source) continue;
      if (!filters.matches([deliveryId, source, reason].join(" "))) continue;
      const row = el("li");
      const label = el("span");
      label.append(source?.includes("/") ? repositoryLink(source) : source ?? "Unknown source", " · ", el("code", deliveryId.slice(0, 12)), el("span", reason, "sub"));
      const replay = {
        label: "Replay delivery " + deliveryId,
        icon: "rotate-ccw",
        run: async () => {
          if (!await confirmAction({ title: "Replay delivery?", action: "Replay", body: "Relay will retry the original signed webhook.",
            facts: [["Source", [source ?? "Unknown"]], ["Delivery", [el("code", deliveryId)]]] })) return;
          try {
            await api("POST", "/api/relay/replay", { deliveryId, generation });
            notify("Delivery queued");
          } finally {
            await load();
          }
        },
      };
      const action = el("span");
      action.append(actionButton(replay, ""));
      row.append(label, action);
      contextMenu(row, () => [[
        { ...replay, label: "Replay delivery…" },
        {
          label: "Copy delivery ID",
          icon: "copy",
          run: async () => {
            if (!(await copyText(deliveryId))) throw new Error("Could not copy delivery ID");
            notify("Copied delivery ID");
          },
        },
      ]]);
      rows.append(row);
    }
    show(list, [failures, filters.values, more], () => [
      rows.childElementCount ? rows : el("p", failures.length ? "No matching deliveries" : "No failed deliveries", "sub"),
      ...(more ? [button("Load more failures", "chevrons-down", () => load(failures.at(-1)?.deliveryId))] : []),
    ]);
  }

  /** @param {string} [after] @param {boolean} [poll] @param {import("./lib/api.js").FullRead | null} [read] */
  async function load(after, poll = false, read = null) {
    if (poll && loading) return;
    loading = true;
    const reading = ++revision;
    try {
      /** @type {ReturnType<typeof import("../src/projection").relayView>} */
      const health = await api("GET", "/api/relay" + (after ? "?after=" + after : ""), undefined, { read });
      if (reading !== revision) return;
      // Refresh the whole range the operator opened. Publish once, after the last page.
      let { queue } = health;
      let loaded = after ? pages + 1 : 1;
      while (!after && queue?.more && loaded < pages) {
        const cursor = queue.failures.at(-1)?.deliveryId;
        if (!cursor) throw new Error("Missing Relay cursor");
        /** @type {typeof health} */
        const next = await api("GET", "/api/relay?after=" + cursor, undefined, { read });
        if (reading !== revision) return;
        if (!next.queue) throw new Error("Relay read interrupted");
        queue = { ...next.queue, failures: queue.failures.concat(next.queue.failures) };
        loaded++;
      }
      const { fact, facts } = factList();
      fact("Connection", [badge(health.badge)]);
      for (const copy of health.copies) {
        fact(copy.name, copy.state === "online" ? copy.peers.flatMap(peer => peer.badge ? [badge(peer.badge)] : []) : [badge(copy.badge)]);
      }
      if (queue) {
        fact("Queue", [queue.depth + " outstanding", el("span", queue.retrying + " retrying · " + queue.failed + " failed", "sub")]);
        if (queue.storage) fact("Storage", [badge(queue.storage)]);
        fact("Oldest", [queue.oldest ? relativeEl(queue.oldest) : queue.depth ? "Unknown" : "No backlog"]);
        fact("Last success", [queue.lastSuccess ? relativeEl(queue.lastSuccess) : "None yet"]);
      }
      show(stats, [health.copies, health.state, queue], () => [facts]);
      list.hidden = !queue;
      failures = after && queue ? failures.concat(queue.failures) : queue?.failures ?? [];
      if (queue) pages = loaded;
      more = !!queue?.more;
      filters.setOptions("source", [...new Set(failures.map(f => f.source).filter(s => s !== null))].sort().map(value => ({ value, label: value })));
      draw();
    } catch {
      if (reading !== revision) return;
      show(stats, "error", () => [el("p", "Relay status is stale. Refresh to try again.", "muted")]);
      list.hidden = true;
    } finally {
      if (reading === revision) loading = false;
    }
  }
  void load();
  return load;
}
