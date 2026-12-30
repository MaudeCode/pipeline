// @ts-check
import { api, saveRevision } from "../lib/api.js";
import { when } from "../lib/format.js";
import { confirmAction } from "./confirm.js";
import { block, factList } from "./detail.js";
import { formDialog } from "./dialog.js";
import { $, actionButton, el, show } from "./elements.js";
import { flagLink } from "./flags.js";
import { contextMenu } from "./menu.js";
import { notify } from "./notify.js";

const path = "/api/release-notes";

/** @param {string} repository @param {any} snapshot @param {import("../lib/api.js").FullRead | null} [read] @param {AbortSignal} [signal] */
export async function readEdition(repository, snapshot, read = null, signal) {
  try {
    const [preview, history] = await Promise.all([
      api("GET", path + "?" + new URLSearchParams({ repository, runId: snapshot.runId }), undefined, { read, signal }),
      api("GET", path + "/history?" + new URLSearchParams({ repository }), undefined, { read, signal }),
    ]);
    if (!preview || !history || signal?.aborted) return null;
    if (preview.snapshotId !== snapshot.id || preview.revision !== history.revision) return { error: "Notes changed. Refresh this build." };
    return { repository, ...preview, publications: history.publications };
  } catch (error) {
    if (signal?.aborted) return null;
    return { error: /** @type {Error} */ (error).message };
  }
}

/** @type {{ edition: any, snapshot: any, id: string, original: any }} */
let editing;
const testing = /** @type {HTMLTextAreaElement} */ ($("testing"));
const summary = /** @type {HTMLTextAreaElement} */ ($("summary"));
const approved = /** @type {HTMLInputElement} */ ($("approved"));
const highlights = /** @type {HTMLInputElement} */ ($("highlights"));
const reason = /** @type {HTMLInputElement} */ ($("note-reason"));
// Copy approval belongs to these exact words.
summary.addEventListener("input", () => { approved.checked = false; });
const editor = formDialog("edition", [], async () => {
  const { edition, snapshot, id, original } = editing;
  const text = summary.value.trim();
  const ids = highlights.value.split(",").map(s => s.trim()).filter(Boolean);
  if (!text && !testing.value.trim()) throw new Error("Enter testing instructions or a public summary.");
  if (approved.checked && !text) throw new Error("Enter the summary to approve.");
  if (ids.length && !approved.checked) throw new Error("Highlights require an approved public summary.");
  const entry = { featureId: id, sourceId: original?.sourceId ?? crypto.randomUUID(), testing: testing.value.trim() || undefined,
    summary: text || undefined, approved: approved.checked, highlights: ids };
  if (!reason.value.trim()) throw new Error("Enter a reason for the change.");
  const entries = [...(edition.edit?.entries ?? [])];
  if (original) entries[entries.indexOf(original)] = entry;
  else entries.push(entry);
  if (!await confirmAction({ title: "Save release notes?", action: "Save", facts: [
    ["Repository", [edition.repository]], ["Build", [snapshot.version + " (" + snapshot.number + ")"]], ["Feature", [id]],
    ["Public summary", [text || "None"]], ["Highlights", [ids.join(", ") || "None"]],
  ], body: approved.checked ? "Approved copy can publish automatically when Apple confirms availability." :
    "This summary stays private. An unapproved summary withholds an earlier pending launch." })) return;
  try {
    await saveRevision(path, { repository: edition.repository, runId: snapshot.runId, snapshotId: snapshot.id,
      expectedRevision: edition.revision, entries, reason: reason.value.trim() });
    editor.close();
    notify("Release notes saved");
  } catch (error) {
    if (/** @type {any} */ (error).status === 409) editor.close();
    throw error;
  }
});

/** @param {any} detail */
export function renderEdition(detail) {
  const edition = detail?.edition;
  const node = $("d-edition");
  node.hidden = !edition;
  show(node, [edition, detail?.archive?.snapshot.id], () => {
    if (!edition) return [];
    if (edition.error) return [el("p", edition.error, "field-error")];
    const { snapshot } = detail.archive;
    const { fact, facts } = factList();
    const published = edition.publications.filter((/** @type {any} */ p) => p.snapshotId === snapshot.id);
    const locked = published.some((/** @type {any} */ p) => p.channel !== "internal");
    for (const [key, label] of Object.entries({ internal: "Internal", beta: "Public beta", store: "App Store" })) {
      const preview = edition[key];
      const notes = preview?.storeNotes ?? preview?.delta;
      fact(label, [!preview ? "No preview" : notes.map((/** @type {any} */ n) => n.text).join(" · ") || "No new entries",
        ...(preview?.releasedAt ? [el("span", "Published " + when(preview.releasedAt), "sub")] : [])]);
    }
    for (const note of edition.edit?.entries ?? []) {
      if (!note.featureId && !note.approved && note.summary) fact("Pending", [note.summary]);
    }
    for (const id of snapshot.declared) {
      const entries = (edition.edit?.entries ?? []).filter((/** @type {any} */ n) => n.featureId === id);
      const original = entries.find((/** @type {any} */ n) => n.summary) ?? entries[0];
      const launch = original?.summary ? original : edition.edit?.launches.find((/** @type {any} */ n) => n.featureId === id);
      const editAction = {
        label: "Edit launch for " + id,
        icon: "pencil",
        run: async () => {
          editing = { edition, snapshot, id, original };
          editor.open(() => {
            $("edition-heading").textContent = "Edit launch · " + id;
            testing.value = original?.testing ?? "";
            summary.value = launch?.summary ?? "";
            approved.checked = !!launch?.approved;
            highlights.value = launch?.highlights.join(", ") ?? "";
          });
        },
      };
      const edit = actionButton(editAction, "quiet");
      const line = el("span", launch?.summary ?? "No summary");
      if (original?.testing) line.append(el("span", "Testing · " + original.testing, "sub"));
      if (launch?.highlights.length) line.append(el("span", "Highlights · " + launch.highlights.join(", "), "sub"));
      const row = fact(launch?.approved ? "Approved" : "Pending", [flagLink(edition.repository, id), line, ...(locked ? [] : [edit])]);
      if (!locked) contextMenu(row, () => [[{ ...editAction, label: "Edit launch…" }]]);
    }
    return [...block("Release notes · revision " + edition.revision).children, facts];
  });
}
