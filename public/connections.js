// @ts-check
// App Store Connect, which tells Pipeline which builds people have, and Kanvil, where a flag's cleanup ticket goes.
import { confirmAction } from "./ui/confirm.js";
import { block } from "./ui/detail.js";
import { formDialog } from "./ui/dialog.js";
import { api, start } from "./lib/api.js";
import { $, actionButton, badge, copyText, el, relativeEl, show } from "./ui/elements.js";
import { contextMenu } from "./ui/menu.js";
import { notify } from "./ui/notify.js";
import { repositoryLink } from "./ui/repositories.js";

const path = "/api/connections";
/** @type {{ unreadable: boolean, apple: { keyId: string, fixed: boolean } | null, kanvil: { url: string, fixed: boolean } | null, apps: { repository: string, badge: { label: string, tone: string }, checkedAt: string | null, fixed: boolean, project: { id: string, name: string } | null }[] }} */
let connections;
/** The projects Kanvil offers, or why it could not be asked. Null until it has answered. @type {{ id: string, name: string }[] | string | null} */
let projects = null;

/** Rows with something on the left and its state or control on the right. @param {[(Node | string)[], Node][]} lines */
function rows(lines) {
  const list = el("ol", undefined, "rows");
  for (const [left, right] of lines) {
    const li = el("li");
    const label = el("span");
    const aside = el("span");
    label.append(...left);
    aside.append(right);
    li.append(label, aside);
    list.append(li);
  }
  return list;
}

/** Shared action descriptors for a service block: connect it, or replace its credential and disconnect it.
 * @param {"apple" | "kanvil"} what @param {string} name @param {boolean} on @param {string} body what stops
 * @returns {import("./ui/elements.js").Action[]} */
function serviceActions(what, name, on, body) {
  const open = async () => dialogs[what].open(form => {
    if (what === "kanvil" && connections.kanvil) /** @type {HTMLInputElement} */ (form.elements.namedItem("url")).value = connections.kanvil.url;
  });
  if (!on) return [{ label: `Connect ${name}`, icon: "plus", run: open }];
  return [
    { label: `Replace the ${name} ${what === "apple" ? "key" : "token"}`, icon: "rotate-ccw", run: open },
    {
      label: `Disconnect ${name}`,
      icon: "ban",
      danger: true,
      run: async () => {
        if (!(await confirmAction({ title: `Disconnect ${name}?`, body, action: "Disconnect", danger: true }))) return;
        connections = await api("DELETE", `${path}/${what}`);
        if (what === "kanvil") projects = null;
        render();
        notify(`${name} disconnected`);
      },
    },
  ];
}

/** The buttons of a service: connect it, or replace what it is connected with and disconnect it.
 * @param {"apple" | "kanvil"} what @param {string} name @param {boolean} on @param {string} body what stops */
function actions(what, name, on, body) {
  const list = serviceActions(what, name, on, body);
  if (!on) return actionButton(/** @type {import("./ui/elements.js").Action} */ (list[0]), "primary");
  const group = el("span", undefined, "row-action-group");
  group.append(...list.map(action => actionButton(action, "quiet")));
  return group;
}

/** Where one app's cleanup tickets go, saved as it is chosen. @param {typeof connections.apps[number]} app */
function projectSelect({ repository, project }) {
  const select = el("select");
  select.setAttribute("aria-label", `Cleanup tickets for ${repository}`);
  const offered = Array.isArray(projects) ? projects : [];
  const listed = project && !offered.some(p => p.id === project.id) ? [project, ...offered] : offered;
  for (const { id, name } of [{ id: "", name: "Off" }, ...listed]) {
    const option = el("option", name);
    option.value = id;
    select.append(option);
  }
  select.value = project?.id ?? "";
  select.disabled = !Array.isArray(projects);
  select.onchange = async () => {
    select.disabled = true;
    try {
      connections = await api("PUT", path + "/tickets", { repository, projectId: select.value || null });
      notify(select.value ? "Cleanup tickets on" : "Cleanup tickets off");
      render();
    } catch (error) {
      select.value = project?.id ?? "";
      select.disabled = false;
      notify(/** @type {Error} */ (error).message, true);
    }
  };
  return select;
}

function render() {
  const { unreadable, apple, kanvil, apps } = connections;
  $("c-unreadable").hidden = !unreadable;
  const appleDisconnectBody = "Pipeline stops seeing which builds are in TestFlight and on the App Store, and opens no cleanup tickets.";
  const kanvilDisconnectBody = "Pipeline opens no more cleanup tickets. The ones it opened stay.";
  show($("c-apple"), [apple, apps.map(a => [a.repository, a.badge, a.checkedAt])], () => [contextMenu(block("App Store Connect",
    apple?.fixed ? undefined : actions("apple", "App Store Connect", !!apple, appleDisconnectBody),
    !apple && !apps.length ? el("p", "Not connected", "muted small") :
      apps.length ? rows(apps.map(a => [[repositoryLink(a.repository), ...(a.checkedAt ? [sub("Checked ", relativeEl(a.checkedAt))] : [])], badge(a.badge)])) :
        el("p", "No app's builds are trusted yet", "muted small")), () =>
    connections.apple?.fixed ? [] : [serviceActions("apple", "App Store Connect", !!connections.apple, appleDisconnectBody)])]);
  show($("c-kanvil"), [kanvil], () => [contextMenu(block("Kanvil",
    kanvil?.fixed ? undefined : actions("kanvil", "Kanvil", !!kanvil, kanvilDisconnectBody),
    el("p", kanvil ? new URL(kanvil.url).host : "Not connected", kanvil ? "" : "muted small")), () => [
    ...(connections.kanvil?.fixed ? [] : [serviceActions("kanvil", "Kanvil", !!connections.kanvil, kanvilDisconnectBody)]),
    ...(connections.kanvil ? [[{
      label: "Copy address",
      icon: "copy",
      run: async () => {
        const url = connections.kanvil?.url;
        if (!url || !(await copyText(url))) throw new Error("Could not copy address");
        notify("Copied address");
      },
    }]] : []),
  ])]);
  const ready = !!kanvil && apps.length > 0;
  $("c-tickets").hidden = !ready;
  show($("c-tickets"), ready && [apps.map(a => [a.repository, a.fixed, a.project]), projects], () => !ready ? [] : [block("Cleanup tickets", undefined,
    el("p", "Opened once a flag's feature is in public TestFlight.", "field-hint"),
    ...(typeof projects === "string" ? [el("p", projects, "field-error")] : []),
    rows(apps.map(a => [[repositoryLink(a.repository)], a.fixed ? el("span", a.project?.name ?? "Off") : projectSelect(a)])))]);
}

/** A muted second line. @param {...(Node | string)} parts */
function sub(...parts) {
  const line = el("span", undefined, "sub");
  line.append(...parts);
  return line;
}

/** Ask Kanvil which projects there are. The page stands without the answer. @param {import("./lib/api.js").FullRead | null} [read] */
async function readProjects(read = null) {
  projects = connections.kanvil ? await api("GET", path + "/projects", undefined, { read }).then(answer => answer.projects, error => error.message) : null;
  render();
}

/** @param {"apple" | "kanvil"} what @param {string[]} fields */
const connect = (what, fields) => {
  const dialog = formDialog(what, fields, async form => {
    connections = await api("PUT", `${path}/${what}`, Object.fromEntries(new FormData(form)));
    dialog.close();
    form.reset();
    render();
    notify(what === "apple" ? "App Store Connect connected" : "Kanvil connected");
    if (what === "kanvil") await readProjects();
  });
  return dialog;
};
const dialogs = { apple: connect("apple", ["issuerId", "keyId", "privateKey"]), kanvil: connect("kanvil", ["url", "token"]) };

connections = start(async (changes, _fresh, read = null) => {
  connections = await api("GET", path, undefined, { read });
  render();
  // Another tab may have connected a different Kanvil.
  if (!changes?.every(c => c.resource === "distribution")) await readProjects(read);
}).connections;
render();
void readProjects();
