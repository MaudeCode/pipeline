// @ts-check
// A searchable dropdown.
import { $, el } from "./elements.js";

/** @typedef {{ value: string, label: string, detail?: string }} ComboOption */

/** Options with `current` kept selectable, marked as no longer listed. @param {ComboOption[]} options @param {string} current @param {string} [label] */
export function keepCurrent(options, current, label = current) {
  return current && !options.some((o) => o.value === current) ? [{ value: current, label, detail: "not found" }, ...options] : options;
}

/**
 * Searchable dropdown following the WAI-ARIA 1.2 combobox pattern. The visible input `f-<field>`
 * filters the listbox `l-<field>`; the hidden input `v-<field>` holds the submitted value.
 * Strict mode accepts only listed values; otherwise typed text is the value.
 */
export class Combobox {
  /** @param {string} field @param {(value: string) => void} [onChange] */
  constructor(field, onChange) {
    this.field = field;
    this.input = /** @type {HTMLInputElement} */ ($(`f-${field}`));
    this.hidden = /** @type {HTMLInputElement} */ ($(`v-${field}`));
    this.list = $(`l-${field}`);
    this.onChange = onChange;
    /** @type {ComboOption[]} */
    this.options = [];
    /** @type {ComboOption[]} */
    this.shown = [];
    this.strict = true;
    this.active = -1;
    this.committed = "";
    this.list.popover = "manual";
    /** @param {Event} e */
    this._reposition = (e) => {
      if (e.target !== this.list) this.position();
    };
    const dialog = this.input.closest("dialog");
    dialog?.addEventListener("close", () => this.close());
    dialog?.addEventListener("transitionend", (e) => {
      if (e.target === dialog && !this.list.hidden) this.position();
    });
    this.input.addEventListener("focus", () => this.open(""));
    this.input.addEventListener("click", () => this.open(""));
    this.input.addEventListener("input", () => {
      if (!this.strict) this.hidden.value = this.input.value;
      this.open(this.input.value);
    });
    this.input.addEventListener("keydown", (e) => this.key(e));
    this.input.addEventListener("blur", () => this.commit());
    // mousedown keeps focus in the input, so blur does not commit before the click selects.
    this.list.addEventListener("mousedown", (e) => {
      e.preventDefault();
      const li = /** @type {HTMLElement} */ (e.target).closest("li[data-index]");
      if (li) this.choose(this.shown[Number(/** @type {HTMLElement} */ (li).dataset.index)]);
    });
  }

  get value() {
    return this.hidden.value;
  }

  set value(value) {
    this.hidden.value = value;
    this.committed = value;
    this.input.value = this.options.find((o) => o.value === value)?.label ?? value;
  }

  /** @param {ComboOption[]} options @param {boolean} strict */
  setOptions(options, strict) {
    this.options = options;
    this.strict = strict;
    this.input.disabled = false;
    this.input.placeholder = strict ? `Search ${this.list.getAttribute("aria-label")?.toLowerCase()}` : "";
    if (document.activeElement === this.input && options.length) this.open(this.input.value);
  }

  /** Empty and disabled, with `text` as the placeholder. @param {string} text */
  disable(text) {
    this.close();
    this.options = [];
    this.hidden.value = "";
    this.committed = "";
    this.input.value = "";
    this.input.placeholder = text;
    this.input.disabled = true;
  }

  /** @param {string} query */
  open(query) {
    const wasClosed = this.list.hidden;
    const q = query.trim().toLowerCase();
    // A query equal to the current label shows everything, so reopening is not pre-filtered.
    const current = this.options.find((o) => o.value === this.hidden.value)?.label.toLowerCase();
    this.shown = !q || q === current ? this.options : this.options.filter((o) => `${o.label} ${o.value}`.toLowerCase().includes(q));
    if (!this.options.length) return this.close();
    this.active = this.strict && this.shown.length ? Math.max(0, this.shown.findIndex((o) => o.value === this.hidden.value)) : -1;
    this.render();
    this.list.hidden = false;
    if (!this.list.matches(":popover-open")) this.list.showPopover();
    this.position();
    this.highlight(-1, this.active);
    this.input.setAttribute("aria-expanded", "true");
    if (wasClosed) {
      window.addEventListener("resize", this._reposition);
      window.addEventListener("scroll", this._reposition, true);
    }
  }

  close() {
    if (!this.list.hidden) {
      window.removeEventListener("resize", this._reposition);
      window.removeEventListener("scroll", this._reposition, true);
    }
    this.list.hidden = true;
    if (this.list.matches(":popover-open")) this.list.hidePopover();
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
  }

  /** Anchor the top-layer listbox to the input, flipping above when space below is tighter than above. */
  position() {
    if (this.list.hidden) return;
    const rect = this.input.getBoundingClientRect();
    // An input scrolled out of the dialog's view has its list at that edge of the screen, not past it.
    const onScreen = (/** @type {number} */ y) => Math.min(Math.max(y, 0), window.innerHeight);
    const inputTop = onScreen(rect.top);
    const inputBottom = onScreen(rect.bottom);
    const gap = 4;
    const edge = 8;
    const maxCap = 240;
    const spaceBelow = Math.max(0, window.innerHeight - inputBottom - gap - edge);
    const spaceAbove = Math.max(0, inputTop - gap - edge);
    const flipUp = spaceBelow < Math.min(maxCap, this.list.scrollHeight + 2) && spaceAbove > spaceBelow;
    const available = flipUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(48, Math.min(maxCap, Math.floor(available)));
    const width = Math.min(Math.round(rect.width), window.innerWidth - 2 * edge);
    const left = Math.min(Math.max(Math.round(rect.left), edge), Math.max(edge, window.innerWidth - width - edge));
    this.list.style.width = `${width}px`;
    this.list.style.left = `${left}px`;
    this.list.style.maxHeight = `${maxHeight}px`;
    if (flipUp) {
      this.list.style.top = "auto";
      this.list.style.bottom = `${Math.round(window.innerHeight - inputTop + gap)}px`;
    } else {
      this.list.style.bottom = "auto";
      this.list.style.top = `${Math.round(inputBottom + gap)}px`;
    }
  }

  render() {
    if (!this.shown.length) {
      const none = el("li", "No matches", "none");
      none.setAttribute("role", "presentation");
      this.list.replaceChildren(none);
      this.input.removeAttribute("aria-activedescendant");
      return;
    }
    this.list.replaceChildren(
      ...this.shown.map((o, i) => {
        const li = el("li");
        li.id = `l-${this.field}-${i}`;
        li.setAttribute("role", "option");
        li.dataset.index = String(i);
        li.setAttribute("aria-selected", String(i === this.active));
        li.append(el("span", o.label));
        if (o.detail) li.append(el("span", o.detail, "detail"));
        return li;
      }),
    );
  }

  /** Move the active highlight in O(1) without rebuilding option nodes. @param {number} prev @param {number} next */
  highlight(prev, next) {
    const prior = prev >= 0 && prev !== next ? this.list.children[prev] : null;
    if (prior) prior.setAttribute("aria-selected", "false");
    const active = next >= 0 ? this.list.children[next] : null;
    if (active) {
      if (active.getAttribute("aria-selected") !== "true") active.setAttribute("aria-selected", "true");
      this.input.setAttribute("aria-activedescendant", active.id);
      active.scrollIntoView({ block: "nearest" });
    } else {
      this.input.removeAttribute("aria-activedescendant");
    }
  }

  /** @param {KeyboardEvent} e */
  key(e) {
    const isOpen = !this.list.hidden;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen) return this.open("");
      if (!this.shown.length) return;
      const prev = this.active;
      const next =
        e.key === "ArrowDown"
          ? prev < 0 ? 0 : Math.min(prev + 1, this.shown.length - 1)
          : prev < 0 ? this.shown.length - 1 : Math.max(prev - 1, 0);
      if (next === prev) return;
      this.active = next;
      this.highlight(prev, next);
    } else if ((e.key === "Home" || e.key === "End") && isOpen && this.shown.length) {
      e.preventDefault();
      const prev = this.active;
      const next = e.key === "Home" ? 0 : this.shown.length - 1;
      if (next === prev) return;
      this.active = next;
      this.highlight(prev, next);
    } else if (e.key === "Enter" && isOpen) {
      e.preventDefault();
      if (this.active >= 0 && this.shown[this.active]) this.choose(this.shown[this.active]);
      else if (!this.strict) this.commit();
    } else if (e.key === "Escape" && isOpen) {
      // Close the list and revert without committing or closing the dialog around it.
      e.preventDefault();
      e.stopPropagation();
      this.cancel();
    }
  }

  /** @param {ComboOption | undefined} option */
  choose(option) {
    if (!option) return;
    const changed = option.value !== this.hidden.value;
    this.value = option.value;
    this.close();
    if (changed) this.onChange?.(option.value);
  }

  /** Close the listbox and revert to the previously committed value. */
  cancel() {
    this.value = this.committed;
    this.close();
  }

  /** Leave the field showing a valid choice: an exact typed match is taken, anything else reverts. */
  commit() {
    this.close();
    if (!this.strict) {
      this.committed = this.hidden.value;
      return;
    }
    const typed = this.input.value.trim().toLowerCase();
    // Text matching the current choice keeps it, so another option with the same label (two workflows
    // both named "Deploy") cannot take its place on blur or save.
    const current = this.options.find((o) => o.value === this.hidden.value);
    if (current && current.label.toLowerCase() === typed) return (this.value = this.hidden.value), undefined;
    const exact = this.options.find((o) => o.label.toLowerCase() === typed || o.value.toLowerCase() === typed);
    if (exact && exact.value !== this.hidden.value) this.choose(exact);
    else this.value = this.hidden.value;
  }
}
