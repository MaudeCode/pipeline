// @ts-check
// Schedule editor modal: cascading org/repository selects, workflow/ref/timezone comboboxes, cron repeat builder, preview, and submission.
import { formatZoned, parseCronShape } from "../lib/format.js";
import { api, readGroup } from "../lib/http.js";
import { refresh } from "../lib/live.js";
import { Combobox, keepCurrent } from "./combobox.js";
import { formDialog } from "./dialog.js";
import { $, el } from "./elements.js";
import { notify } from "./notify.js";
import { installedRepositories, repositorySelects } from "./repositories.js";

const FIELDS = ["name", "repository", "workflow", "ref", "cron", "timezone", "inputs"];
const BROWSER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
/** Valid `owner/repo` shape for a URL-prefilled repository; malformed values are left blank. */
const REPO_SHAPE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
/** Safe Git ref characters when `/api/refs` cannot supply the full branch list. */
const SAFE_REF = /^(?![/-])(?!.*(?:\.\.|\/\/|@\{|\.lock$|\/$|\.$|(?:^|\/)\.))[^\x00-\x20\x7f~^:?*[\\<>]{1,255}$/;
const WORKFLOWS_DIR = ".github/workflows/";
const field = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ ($(id));
/** Name for a duplicated schedule: "<name> copy", trimmed to the 100-character limit when needed. @param {string} name */
const copyName = (name) => (name.length + 5 <= 100 ? `${name} copy` : `${name.slice(0, 95).trimEnd()} copy`);

/**
 * Mount the schedule editor dialog and its workflow, ref, time zone, and cron builder controls.
 * @param {object} options
 * @param {(schedule: any) => void} options.onSaved
 */
export function scheduleEditor({ onSaved }) {
  /** @type {number | null} */
  let editingId = null;
  let repositoryLoad = 0;
  let defaultZone = "UTC";
  let timezoneEdited = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let previewTimer;
  let previewSeq = 0;

  const editorReads = readGroup();
  const repositories = repositorySelects(
    /** @type {HTMLSelectElement} */ ($("f-org")),
    /** @type {HTMLSelectElement} */ ($("f-repository")),
    () => void loadRepositoryOptions("", ""),
  );

  const workflowPicker = new Combobox("workflow", () => {
    // A blank name takes the workflow's, so most schedules need no typing here.
    const name = field("f-name");
    if (!name.value.trim()) name.value = workflowPicker.input.value;
    $("e-workflow").textContent = "";
  });
  const refPicker = new Combobox("ref");
  const timezonePicker = new Combobox("timezone", () => {
    timezoneEdited = true;
    previewCron();
  });
  timezonePicker.input.addEventListener("input", () => (timezoneEdited = true));

  /**
   * Fill the workflow and ref pickers for the selected repository.
   * When `keepUnknown` is true (editing or duplicating an existing schedule), unlisted values stay selectable as `(not found)`.
   * When false (prefilling a new schedule from a URL), unknown workflows, tags, or invalid refs are left for the person.
   * @param {string} workflow @param {string} ref @param {{ keepUnknown?: boolean }} [options]
   */
  async function loadRepositoryOptions(workflow, ref, { keepUnknown = true } = {}) {
    editorReads.cancel();
    const load = ++repositoryLoad;
    const repository = /** @type {HTMLSelectElement} */ ($("f-repository")).value;
    for (const f of ["workflow", "ref"]) $(`e-${f}`).textContent = $(`h-${f}`).textContent = "";
    if (!repository) {
      workflowPicker.disable("Choose a repository first");
      refPicker.disable("Choose a repository first");
      return;
    }
    const workflowInput = workflow.startsWith(WORKFLOWS_DIR) ? workflow.slice(WORKFLOWS_DIR.length) : workflow;
    const query = `?repository=${encodeURIComponent(repository)}`;
    workflowPicker.disable("Loading workflows…");
    refPicker.disable("Loading branches and tags…");
    const [workflows, refs] = await Promise.allSettled([editorReads.get(`/api/workflows${query}`), editorReads.get(`/api/refs${query}`)]);
    if (load !== repositoryLoad) return; // The repository changed while loading.

    if (workflows.status === "fulfilled") {
      const { workflows: list, filtered } = workflows.value;
      // A stored schedule may name its workflow by file or by ID; keep whichever it uses.
      const stored = workflowInput
        ? list.find((/** @type {any} */ w) => w.file === workflowInput || String(w.id) === workflowInput || w.value === workflowInput)
        : undefined;
      const selectedWorkflow = stored ? (keepUnknown ? workflowInput : stored.value) : (keepUnknown ? workflowInput : "");
      const options = list.map((/** @type {any} */ w) => ({ value: w === stored ? selectedWorkflow : w.value, label: w.name, detail: w.file }));
      workflowPicker.setOptions(keepUnknown ? keepCurrent(options, selectedWorkflow) : options, true);
      workflowPicker.value = selectedWorkflow;
      if (!keepUnknown && stored && !field("f-name").value.trim()) {
        field("f-name").value = stored.name;
      }
      if (!filtered) $("h-workflow").textContent = "Includes workflows without a workflow_dispatch trigger. Grant the GitHub App Contents: read to list only those it can run.";
      if (!list.length) {
        $("e-workflow").textContent = filtered ? "No workflows with a workflow_dispatch trigger" : "No active workflows";
      } else if (!keepUnknown && workflowInput && !stored) {
        $("e-workflow").textContent = filtered
          ? `${workflowInput} was not found or has no workflow_dispatch trigger`
          : `${workflowInput} was not found`;
      }
    } else {
      workflowPicker.setOptions(keepUnknown ? keepCurrent([], workflowInput) : [], false);
      workflowPicker.value = keepUnknown ? workflowInput : "";
      $("e-workflow").textContent = workflows.reason.message;
    }

    if (refs.status === "fulfilled") {
      const { defaultBranch, branches, tags, available, truncated } = refs.value;
      const options = [
        ...branches.map((/** @type {string} */ b) => ({ value: b, label: b, detail: b === defaultBranch ? "default branch" : "" })),
        ...tags.map((/** @type {string} */ t) => ({ value: t, label: t, detail: "tag" })),
      ];
      /** @type {string} */
      let selected;
      if (keepUnknown) {
        selected = ref || defaultBranch;
      } else if (!ref) {
        selected = defaultBranch;
      } else if (available && !truncated) {
        selected = branches.includes(ref) ? ref : defaultBranch;
      } else {
        selected = SAFE_REF.test(ref) && !(tags.includes(ref) && !branches.includes(ref)) ? ref : defaultBranch;
      }
      // A truncated or unavailable list cannot be the whole truth, so typed refs stay allowed.
      refPicker.setOptions(available && !truncated ? (keepUnknown ? keepCurrent(options, selected) : options) : options, available && !truncated);
      refPicker.value = selected;
      if (!available) $("h-ref").textContent = "Grant the GitHub App Contents: read to choose from branches and tags.";
      else if (truncated) $("h-ref").textContent = "Showing the first 1,000 branches and tags; others can be typed.";
    } else {
      refPicker.setOptions([], false);
      refPicker.value = keepUnknown ? ref : "";
      $("e-ref").textContent = refs.reason.message;
    }
  }

  /** @param {string[]} zones */
  function setTimeZones(zones) {
    const browser = zones.includes(BROWSER_ZONE) ? BROWSER_ZONE : null;
    defaultZone = browser ?? "UTC";
    const first = browser ? [{ value: browser, label: browser, detail: "this browser" }] : [];
    if (browser !== "UTC") first.push({ value: "UTC", label: "UTC", detail: "" });
    const rest = zones.filter((z) => z !== browser && z !== "UTC").map((z) => ({ value: z, label: z, detail: "" }));
    timezonePicker.setOptions([...first, ...rest], true);
    if (/** @type {HTMLDialogElement} */ ($("editor")).open && editingId === null && !timezoneEdited && timezonePicker.value !== defaultZone) {
      timezonePicker.value = defaultZone;
      previewCron();
    }
  }

  /** Write the builder's expression into the cron field, and show only the controls the mode uses. */
  function syncCron() {
    const mode = field("f-repeat").value;
    for (const part of document.querySelectorAll(".cron-parts [data-modes]")) {
      /** @type {HTMLElement} */ (part).hidden = !(/** @type {HTMLElement} */ (part).dataset.modes ?? "").split(" ").includes(mode);
    }
    const cron = field("f-cron");
    cron.readOnly = mode !== "custom";
    $("h-cron").hidden = mode !== "custom";
    if (mode !== "custom") {
      const [hour, minute] = (field("f-time").value || "03:00").split(":").map(Number);
      const m = mode === "hourly" ? Math.min(Math.max(Number(field("f-minute").value) || 0, 0), 59) : minute;
      cron.value = {
        hourly: `${m} * * * *`,
        daily: `${m} ${hour} * * *`,
        weekly: `${m} ${hour} * * ${field("f-weekday").value}`,
        monthly: `${m} ${hour} ${field("f-monthday").value} * *`,
      }[/** @type {"hourly" | "daily" | "weekly" | "monthly"} */ (mode)];
    }
    previewCron();
  }

  /** Put an expression into the builder: its matching Repeat mode, or Custom. @param {string} expression */
  function showCron(expression) {
    const shape = parseCronShape(expression);
    if (shape) {
      if (shape.mode === "hourly") field("f-minute").value = String(shape.minute);
      else field("f-time").value = shape.time;
      if (shape.mode === "weekly") field("f-weekday").value = String(shape.day);
      if (shape.mode === "monthly") field("f-monthday").value = String(shape.day);
    }
    field("f-repeat").value = shape?.mode ?? "custom";
    field("f-cron").value = expression;
    syncCron();
  }

  /** Show the next runs for the current cron and time zone, after typing settles. */
  function previewCron() {
    clearTimeout(previewTimer);
    // Never show runs for an expression or zone that has since changed.
    const seq = ++previewSeq;
    $("cron-next").textContent = "";
    previewTimer = setTimeout(async () => {
      const cron = field("f-cron").value;
      const timeZone = timezonePicker.value;
      $("e-cron").textContent = $("e-timezone").textContent = "";
      if (!cron.trim() || !timeZone) return ($("cron-next").textContent = "");
      try {
        const { next } = await api("GET", `/api/cron-preview?${new URLSearchParams({ cron, timezone: timeZone })}`);
        if (seq !== previewSeq) return;
        const list = el("ol");
        list.append(...next.map((/** @type {string} */ t) => el("li", formatZoned(t, timeZone))));
        $("cron-next").replaceChildren(`Next runs in ${timeZone}`, list);
      } catch (err) {
        if (seq !== previewSeq) return;
        $("cron-next").textContent = "";
        const fields = /** @type {any} */ (err).data?.fields ?? {};
        $("e-cron").textContent = fields.cron ?? (fields.timezone ? "" : /** @type {Error} */ (err).message);
        $("e-timezone").textContent = fields.timezone ?? "";
      }
    }, 250);
  }

  const dialog = formDialog("editor", FIELDS, async (form) => {
    workflowPicker.commit();
    refPicker.commit();
    timezonePicker.commit();
    const data = Object.fromEntries(new FormData(form));
    let inputs;
    try {
      inputs = JSON.parse(String(data.inputs || "{}"));
    } catch {
      throw Object.assign(new Error("Invalid inputs"), { data: { fields: { inputs: "Inputs must be valid JSON" } } });
    }
    const body = { ...data, inputs };
    const { schedule } = editingId === null ? await api("POST", "/api/schedules", body) : await api("PUT", `/api/schedules/${editingId}`, body);
    dialog.close();
    notify(`Saved ${schedule.name}`);
    onSaved(schedule);
    await refresh();
  });

  for (const id of ["f-repeat", "f-weekday", "f-monthday", "f-time", "f-minute"]) $(id).addEventListener("input", syncCron);
  $("f-cron").addEventListener("input", previewCron);
  $("editor").addEventListener("close", () => {
    editorReads.cancel();
    repositoryLoad++;
  });

  /** In-flight or completed load of `/api/meta`; retried on failure or bfcache restore so the editor is never left empty. @type {Promise<void> | null} */
  let optionsLoad = null;
  let optionsLoaded = false;
  window.addEventListener("pagehide", () => {
    if (!optionsLoaded) optionsLoad = null;
  });
  function ensureOptions() {
    if (optionsLoad) return optionsLoad;
    const pending = installedRepositories((listed) => repositories.list(listed), {
      onMeta: (meta) => setTimeZones(meta.timeZones),
      onError: (message) => notify(message, true),
    }).then(
      ({ meta }) => {
        if (optionsLoad !== pending) return;
        if (meta.repositoriesError) optionsLoad = null;
        else optionsLoaded = true;
      },
      (err) => {
        if (optionsLoad === pending) optionsLoad = null;
        notify(/** @type {Error} */ (err).message, true);
      },
    );
    optionsLoad = pending;
    return pending;
  }

  /**
   * Open the editor for a new schedule, an existing one, a duplicate, or a URL prefill.
   * @param {any} [s]
   * @param {{ duplicate?: boolean, prefill?: { repository?: string, workflow?: string, ref?: string } }} [options]
   */
  function open(s, options = {}) {
    const duplicate = Boolean(s && options.duplicate);
    const prefill = !s ? options.prefill : undefined;
    editingId = s && !duplicate ? s.id : null;
    timezoneEdited = Boolean(s?.timezone);
    $("editor-heading").textContent = s && !duplicate ? `Edit ${s.name}` : "New schedule";
    const repo = s ? s.repository : (prefill?.repository && REPO_SHAPE.test(prefill.repository) ? prefill.repository : "");
    dialog.open((form) => {
      if (s) {
        for (const f of FIELDS) {
          if (f === "repository") continue;
          const input = /** @type {HTMLInputElement} */ (form.elements.namedItem(f));
          input.value = f === "name" && duplicate ? copyName(s.name) : f === "inputs" ? JSON.stringify(s.inputs, null, 2) : s[f];
        }
      }
      repositories.choose(repo);
      timezonePicker.value = s?.timezone ?? defaultZone;
      showCron(s?.cron ?? "0 3 * * *");
    });
    void ensureOptions();
    void loadRepositoryOptions(s ? s.workflow : (prefill?.workflow ?? ""), s ? s.ref : (prefill?.ref ?? ""), { keepUnknown: Boolean(s) });
  }

  return {
    open,
    /** Open the editor as a new schedule copied from `s` with "<name> copy". @param {any} s */
    duplicate(s) {
      open(s, { duplicate: true });
    },
    /** Open the editor for a new schedule prefilled from `/?new&repository=…&workflow=…&ref=…`. @param {{ repository?: string, workflow?: string, ref?: string }} prefill */
    openPrefill(prefill) {
      open(undefined, { prefill });
    },
  };
}
