// The HTML form omp's `ask` tool (and any extension's `ui.formDialog`) sends
// as one `extension_ui_request` with `method: "form"`, as an inert typed
// model. Port of omp's tools/html-form/{parse,data}.ts, trimmed to what a
// phone sheet draws and submits:
//
// - The markup is only READ, in the inert content of a detached `<template>`
//   (no script runs, no resource is requested); nothing from it is inserted
//   into the page. The sheet draws
//   this allowlisted model with React: text, lists, code, tables, fields and
//   `<booldeck>` cards. A picture is drawn only when it is an inline raster
//   `data:` image; every other source, and every svg, shows as its alt text.
// - Answers keep omp's shapes (`data` by control name): see `formData`.
//   omp rejects names the form does not have and shapes a control cannot
//   carry, so the data is always built from this model, never from the markup.

export type FormSpanStyle = "code" | "strong" | "em" | "mark";

export interface FormSpan {
  text: string;
  style?: FormSpanStyle;
}

export interface ChoiceOption {
  value: string;
  label: FormSpan[];
  checked: boolean;
  disabled: boolean;
}

export interface ChoiceField {
  kind: "choice";
  name: string;
  multi: boolean;
  select: boolean;
  /** The sheet adds a free-text "Other" answer. */
  other: boolean;
  label: FormSpan[];
  options: ChoiceOption[];
  required: boolean;
}

export interface TextField {
  kind: "text";
  name: string;
  type: string;
  multiline: boolean;
  label: FormSpan[];
  value: string;
  placeholder: string;
  required: boolean;
  min?: number;
  max?: number;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  rows: number;
}

export type FormField = ChoiceField | TextField;

export type FormBlock =
  | { kind: "text"; spans: FormSpan[]; heading: boolean }
  | { kind: "list"; items: FormSpan[][]; ordered: boolean }
  | { kind: "pre"; text: string }
  | { kind: "table"; rows: FormSpan[][][]; headerRows: number }
  | { kind: "image"; src: string; alt: string }
  | { kind: "svg"; alt: string }
  | { kind: "mermaid"; source: string }
  | { kind: "field"; field: FormField; index: number };

export interface SwipeCard {
  name: string;
  blocks: FormBlock[];
  yes: string;
  no: string;
}

export interface FormSection {
  title: FormSpan[];
  blocks: FormBlock[];
}

export interface AskForm {
  sections: FormSection[];
  /** Every field in document order; `field` blocks and drafts index into it. */
  fields: FormField[];
  hidden: Array<[name: string, value: string]>;
  cards: SwipeCard[];
}

export type FormValue = string | number | boolean | string[];
export type FormDataValues = Record<string, FormValue>;

const SKIPPED = new Set(["button", "head", "iframe", "link", "meta", "noscript", "script", "style", "template", "title"]);
const BLOCK = new Set([
  "address", "article", "aside", "blockquote", "dd", "details", "div", "dl", "dt", "figure", "figcaption",
  "footer", "header", "li", "main", "nav", "p", "section",
]);
const HEADING = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "summary"]);
const STYLE_OF: Record<string, FormSpanStyle> = {
  b: "strong", code: "code", em: "em", i: "em", kbd: "code", mark: "mark", samp: "code", strong: "strong", tt: "code",
};
const IGNORED_INPUTS = new Set(["button", "file", "image", "reset", "submit"]);
const CONTROL_SELECTOR = "input, select, textarea";
const RASTER_DATA_URL = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/i;

function appendSpan(spans: FormSpan[], text: string, style: FormSpanStyle | undefined): void {
  if (!text) return;
  const last = spans[spans.length - 1];
  if (last && last.style === style) last.text += text;
  else spans.push(style ? { text, style } : { text });
}

function normalizeSpans(spans: FormSpan[]): FormSpan[] {
  const out: FormSpan[] = [];
  for (const span of spans) {
    appendSpan(out, span.text.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n"), span.style);
  }
  const first = out[0];
  if (first) first.text = first.text.replace(/^\s+/, "");
  const last = out[out.length - 1];
  if (last) last.text = last.text.replace(/\s+$/, "");
  return out.filter((span) => span.text !== "");
}

export function spansText(spans: readonly FormSpan[]): string {
  return spans.map((span) => span.text).join("");
}

function flattenLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function children(element: Element): Element[] {
  return Array.from(element.children);
}

function all(root: ParentNode, selector: string): Element[] {
  return Array.from(root.querySelectorAll(selector));
}

function svgTitle(svg: Element): string {
  const label = svg.getAttribute("aria-label");
  if (label) return label.trim();
  const title = children(svg).find((child) => child.localName === "title");
  return flattenLine(title?.textContent ?? "");
}

function mermaidSource(pre: Element): string | undefined {
  const kids = children(pre);
  const code = kids.length === 1 && kids[0]!.localName === "code" ? kids[0] : undefined;
  const classes = `${pre.getAttribute("class") ?? ""} ${code?.getAttribute("class") ?? ""}`;
  return /(?:^|\s)(?:language-)?mermaid(?:\s|$)/i.test(classes) ? (pre.textContent ?? "").trim() : undefined;
}

function sideLabel(element: Element, name: "yes" | "no"): string | undefined {
  return flattenLine(element.getAttribute(name) ?? "") || undefined;
}

function placeholderAttr(control: Element): string {
  return (control.getAttribute("placeholder") ?? "").replace(/[^\S\n]*\r?\n\s*/g, " ");
}

function numberAttr(element: Element, name: string): number | undefined {
  const raw = element.getAttribute(name);
  if (raw === null || raw.trim() === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

type FieldBlock = Extract<FormBlock, { kind: "field" }>;

class FormBuilder {
  private readonly sections: FormSection[] = [];
  private readonly fields: FormField[] = [];
  private readonly hidden: Array<[string, string]> = [];
  private readonly cards: SwipeCard[] = [];
  private inCard = false;
  private readonly groups = new Map<string, ChoiceField>();
  private readonly labelFor = new Map<string, Element>();
  private section: FormSection = { title: [], blocks: [] };
  private inline: FormSpan[] = [];
  private fieldsetDepth = 0;

  constructor(private readonly root: ParentNode) {
    this.sections.push(this.section);
  }

  build(): AskForm {
    const ids = new Set<string>();
    for (const control of all(this.root, CONTROL_SELECTOR)) if (control.id) ids.add(control.id);
    for (const label of all(this.root, "label")) {
      const target = label.getAttribute("for");
      if (target && ids.has(target) && !this.labelFor.has(target)) this.labelFor.set(target, label);
    }
    this.kids(this.root, undefined);
    this.flush(false);
    for (const field of this.fields) {
      if (field.kind !== "choice" || field.select || field.options.length < 2) continue;
      field.other = !field.options.some((option) => /^\s*other\b/i.test(spansText(option.label)));
    }
    return {
      sections: this.sections.filter((section) => section.blocks.length > 0 || section.title.length > 0),
      fields: this.fields,
      hidden: this.hidden,
      cards: this.cards,
    };
  }

  private kids(node: ParentNode, style: FormSpanStyle | undefined): void {
    for (const child of Array.from(node.childNodes)) this.walk(child, style);
  }

  private walk(node: Node, style: FormSpanStyle | undefined): void {
    if (node.nodeType === 3) {
      appendSpan(this.inline, (node as Text).data, style);
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const tag = element.localName;
    if (SKIPPED.has(tag)) return;
    switch (tag) {
      case "br":
        appendSpan(this.inline, "\n", undefined);
        return;
      case "hr":
        this.flush(false);
        return;
      case "input":
      case "select":
      case "textarea":
        this.control(element, undefined);
        return;
      case "label":
        this.labelElement(element, style);
        return;
      case "fieldset":
        if (this.inCard) break;
        this.fieldset(element);
        return;
      case "booldeck":
        if (!this.inCard) this.deck(element);
        return;
      case "card":
        if (this.inCard) return;
        break;
      case "legend":
        this.flush(false);
        this.kids(element, style);
        this.flush(true);
        return;
      case "ul":
      case "ol":
        this.list(element, tag === "ol");
        return;
      case "pre": {
        this.flush(false);
        const source = mermaidSource(element);
        this.section.blocks.push(
          source === undefined
            ? { kind: "pre", text: (element.textContent ?? "").replace(/^\n/, "").trimEnd() }
            : { kind: "mermaid", source },
        );
        return;
      }
      case "table":
        this.table(element);
        return;
      case "img": {
        const src = element.getAttribute("src")?.trim();
        if (!src) return;
        this.flush(false);
        this.section.blocks.push({ kind: "image", src, alt: (element.getAttribute("alt") ?? "").trim() });
        return;
      }
      case "svg":
        this.flush(false);
        this.section.blocks.push({ kind: "svg", alt: svgTitle(element) });
        return;
    }
    if (HEADING.has(tag)) {
      this.flush(false);
      this.kids(element, style);
      this.flush(true);
      return;
    }
    if (BLOCK.has(tag) || tag === "fieldset") {
      this.flush(false);
      this.kids(element, style);
      this.flush(false);
      return;
    }
    this.kids(element, STYLE_OF[tag] ?? style);
  }

  private deck(deck: Element): void {
    this.flush(false);
    const yes = sideLabel(deck, "yes") ?? "Yes";
    const no = sideLabel(deck, "no") ?? "No";
    const outer = this.section;
    this.inCard = true;
    for (const card of all(deck, "card")) {
      this.section = { title: [], blocks: [] };
      this.kids(card, undefined);
      this.flush(false);
      this.cards.push({
        name: card.getAttribute("name") ?? "",
        blocks: this.section.blocks,
        yes: sideLabel(card, "yes") ?? yes,
        no: sideLabel(card, "no") ?? no,
      });
    }
    this.inCard = false;
    this.section = outer;
  }

  private flush(heading: boolean): void {
    const spans = normalizeSpans(this.inline);
    this.inline = [];
    if (spans.length > 0) this.section.blocks.push({ kind: "text", spans, heading });
  }

  private spansOf(element: Element): FormSpan[] {
    const spans: FormSpan[] = [];
    const visit = (node: Node, style: FormSpanStyle | undefined): void => {
      if (node.nodeType === 3) {
        appendSpan(spans, (node as Text).data, style);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      const tag = el.localName;
      if (SKIPPED.has(tag) || tag === "input" || tag === "select" || tag === "textarea" || tag === "svg") return;
      if (tag === "br") {
        appendSpan(spans, "\n", undefined);
        return;
      }
      if (tag === "img") {
        appendSpan(spans, el.getAttribute("alt") ?? "", style);
        return;
      }
      if (BLOCK.has(tag) || HEADING.has(tag)) appendSpan(spans, " ", undefined);
      for (const child of Array.from(el.childNodes)) visit(child, STYLE_OF[tag] ?? style);
    };
    for (const child of Array.from(element.childNodes)) visit(child, undefined);
    return normalizeSpans(spans);
  }

  private labelElement(label: Element, style: FormSpanStyle | undefined): void {
    const controls = all(label, CONTROL_SELECTOR);
    if (controls.length === 0) {
      const target = label.getAttribute("for");
      if (target && this.labelFor.get(target) === label) return;
      this.kids(label, style);
      return;
    }
    this.flush(false);
    const spans = this.spansOf(label);
    for (const control of controls) this.control(control, spans);
  }

  private fieldset(fieldset: Element): void {
    this.flush(false);
    const legend = children(fieldset).find((child) => child.localName === "legend");
    if (this.fieldsetDepth > 0) {
      if (legend) this.walk(legend, undefined);
    } else {
      this.startSection(legend ? this.spansOf(legend) : []);
    }
    this.fieldsetDepth++;
    for (const child of Array.from(fieldset.childNodes)) if (child !== legend) this.walk(child, undefined);
    this.flush(false);
    this.fieldsetDepth--;
    if (this.fieldsetDepth === 0) this.startSection([]);
  }

  private startSection(title: FormSpan[]): void {
    if (this.section.blocks.length === 0 && this.section.title.length === 0) {
      this.section.title = title;
      return;
    }
    this.section = { title, blocks: [] };
    this.sections.push(this.section);
  }

  private list(list: Element, ordered: boolean): void {
    this.flush(false);
    if (list.querySelector(CONTROL_SELECTOR)) {
      this.kids(list, undefined);
      this.flush(false);
      return;
    }
    const items = children(list)
      .filter((child) => child.localName === "li")
      .map((item) => this.spansOf(item))
      .filter((spans) => spans.length > 0);
    if (items.length > 0) this.section.blocks.push({ kind: "list", items, ordered });
  }

  private table(table: Element): void {
    this.flush(false);
    const rows = all(table, "tr").filter((row) => row.closest("table") === table);
    const cellsOf = (row: Element): Element[] => children(row).filter((cell) => cell.localName === "td" || cell.localName === "th");
    if (!table.querySelector(CONTROL_SELECTOR)) {
      const cells = rows.map((row) => cellsOf(row).map((cell) => this.spansOf(cell)));
      let headerRows = 0;
      while (
        headerRows < rows.length
        && (rows[headerRows]!.closest("thead") !== null || cellsOf(rows[headerRows]!).every((cell) => cell.localName === "th"))
      ) headerRows++;
      if (cells.some((row) => row.length > 0)) this.section.blocks.push({ kind: "table", rows: cells, headerRows });
      return;
    }
    let header: FormSpan[][] = [];
    for (const row of rows) {
      const cells = cellsOf(row);
      if (cells.every((cell) => cell.localName === "th") && !row.querySelector(CONTROL_SELECTOR)) {
        header = cells.map((cell) => this.spansOf(cell));
        continue;
      }
      const text: FormSpan[] = [];
      for (const cell of cells) {
        if (cell.querySelector(CONTROL_SELECTOR)) continue;
        const spans = this.spansOf(cell);
        if (spans.length === 0) continue;
        if (text.length > 0) appendSpan(text, " · ", undefined);
        for (const span of spans) appendSpan(text, span.text, span.style);
      }
      if (text.length > 0) this.section.blocks.push({ kind: "text", spans: text, heading: false });
      cells.forEach((cell, column) => {
        for (const control of all(cell, CONTROL_SELECTOR)) {
          const own = control.closest("label");
          const spans = own && cell.contains(own) ? this.spansOf(own) : this.spansOf(cell);
          this.control(control, spans.length > 0 ? spans : (header[column] ?? []));
        }
      });
    }
  }

  private detachedLabel(control: Element): FormSpan[] {
    const label = control.id ? this.labelFor.get(control.id) : undefined;
    if (label) return this.spansOf(label);
    const text = control.getAttribute("aria-label") ?? control.getAttribute("title");
    return text ? normalizeSpans([{ text }]) : [];
  }

  private control(control: Element, wrapping: FormSpan[] | undefined): void {
    this.flush(false);
    if (this.inCard) return;
    const label = wrapping && wrapping.length > 0 ? wrapping : this.detachedLabel(control);
    const name = control.getAttribute("name") ?? "";
    const required = control.hasAttribute("required");
    const tag = control.localName;
    if (tag === "select") {
      const multi = control.hasAttribute("multiple");
      const options: ChoiceOption[] = all(control, "option").map((option) => {
        const text = flattenLine(option.textContent ?? "");
        return {
          value: option.getAttribute("value") ?? text,
          label: [{ text }],
          checked: option.hasAttribute("selected"),
          disabled: option.hasAttribute("disabled"),
        };
      });
      if (!multi && !options.some((option) => option.checked)) {
        const first = options.find((option) => !option.disabled);
        if (first) first.checked = true;
      }
      this.addField({ kind: "choice", name, multi, select: true, other: false, label, options, required });
      return;
    }
    if (tag === "textarea") {
      this.addField({
        kind: "text", name, type: "textarea", multiline: true,
        label: label.length > 0 ? label : nameLabel(name),
        value: (control.textContent ?? "").replace(/^\r?\n/, ""),
        placeholder: placeholderAttr(control), required,
        minLength: numberAttr(control, "minlength"), maxLength: numberAttr(control, "maxlength"),
        rows: numberAttr(control, "rows") ?? 4,
      });
      return;
    }
    const type = (control.getAttribute("type") ?? "text").toLowerCase();
    if (IGNORED_INPUTS.has(type)) return;
    const value = control.getAttribute("value");
    if (type === "hidden") {
      if (name) this.hidden.push([name, value ?? ""]);
      return;
    }
    if (type === "radio" || type === "checkbox") {
      const option: ChoiceOption = {
        value: value ?? "on",
        label: label.length > 0 ? label : [{ text: value ?? name }],
        checked: control.hasAttribute("checked"),
        disabled: control.hasAttribute("disabled"),
      };
      const key = `${type}\0${name}`;
      const group = this.groups.get(key);
      if (group) {
        group.options.push(option);
        group.required ||= required;
        return;
      }
      const field: ChoiceField = {
        kind: "choice", name, multi: type === "checkbox", select: false, other: false, label: [], options: [option], required,
      };
      this.groups.set(key, field);
      this.addField(field);
      return;
    }
    this.addField({
      kind: "text", name, type, multiline: false,
      label: label.length > 0 ? label : nameLabel(name),
      value: value ?? "", placeholder: placeholderAttr(control), required,
      min: numberAttr(control, "min"), max: numberAttr(control, "max"),
      pattern: control.getAttribute("pattern") ?? undefined,
      minLength: numberAttr(control, "minlength"), maxLength: numberAttr(control, "maxlength"),
      rows: 1,
    });
  }

  private addField(field: FormField): FieldBlock {
    const block: FieldBlock = { kind: "field", field, index: this.fields.length };
    this.fields.push(field);
    this.section.blocks.push(block);
    return block;
  }
}

function nameLabel(name: string): FormSpan[] {
  return name ? [{ text: name.replace(/[_-]+/g, " ") }] : [];
}

/**
 * Model of `html`, or null when this page cannot make an inert document.
 * The markup is parsed into a `<template>`'s content inside a scripting-less
 * `createHTMLDocument`: that content belongs to an inert document, so no
 * script runs and no image, stylesheet or frame is requested, in any
 * browser. Content outside the first `<form>` is ignored when one exists.
 */
export function parseAskForm(html: string): AskForm | null {
  if (typeof document === "undefined") return null;
  const template = document.implementation.createHTMLDocument("").createElement("template");
  template.innerHTML = html;
  return new FormBuilder(template.content.querySelector("form") ?? template.content).build();
}

/** An image block's `data:` source when it is an inline raster picture; never any other URL. */
export function inlineImageSource(src: string): string | null {
  return RASTER_DATA_URL.test(src) ? src : null;
}

// ─── Answers ────────────────────────────────────────────────────────────────

export function isArrayChoice(field: ChoiceField): boolean {
  return field.multi && field.options.length > 1;
}

/** What the phone has picked: by field index (`AskForm.fields`) and card index. */
export interface FormDraft {
  checked: Record<number, number[]>;
  /** Free-text "Other" answer per choice field. */
  other: Record<number, string>;
  text: Record<number, string>;
  /** Swiped cards: absent means skipped. */
  cards: Record<number, boolean>;
}

/** Preselected options and prefilled text, as the markup marked them. */
export function initialFormDraft(form: AskForm): FormDraft {
  const draft: FormDraft = { checked: {}, other: {}, text: {}, cards: {} };
  form.fields.forEach((field, index) => {
    if (field.kind === "text") draft.text[index] = field.value;
    else {
      const checked = field.options.flatMap((option, at) => (option.checked && !option.disabled ? [at] : []));
      // A single answer keeps one choice, as omp reads the first one checked.
      draft.checked[index] = field.multi ? checked : checked.slice(0, 1);
    }
  });
  return draft;
}

/** Choose an option of a radio group or single select; toggle it in a checkbox group or multi-select. */
export function pickFormOption(draft: FormDraft, form: AskForm, index: number, option: number): FormDraft {
  const field = form.fields[index];
  if (!field || field.kind !== "choice" || !field.options[option] || field.options[option]!.disabled) return draft;
  const current = draft.checked[index] ?? [];
  if (field.multi) {
    const next = current.includes(option) ? current.filter((at) => at !== option) : [...current, option];
    return { ...draft, checked: { ...draft.checked, [index]: next } };
  }
  // A single answer: picking an option replaces any typed "Other" text.
  return { ...draft, checked: { ...draft.checked, [index]: [option] }, other: { ...draft.other, [index]: "" } };
}

/** Type into a field's "Other" answer; on a single-answer field typed text replaces the picked option. */
export function setFormOther(draft: FormDraft, form: AskForm, index: number, value: string): FormDraft {
  const field = form.fields[index];
  if (!field || field.kind !== "choice" || !field.other) return draft;
  const checked = !field.multi && value.trim() !== "" ? { ...draft.checked, [index]: [] } : draft.checked;
  return { ...draft, checked, other: { ...draft.other, [index]: value } };
}

export function setFormText(draft: FormDraft, index: number, value: string): FormDraft {
  return { ...draft, text: { ...draft.text, [index]: value } };
}

/** Swipe a card right (`true`) or left (`false`); the same verdict again skips it. */
export function setFormCard(draft: FormDraft, index: number, verdict: boolean): FormDraft {
  const cards = { ...draft.cards };
  if (cards[index] === verdict) delete cards[index];
  else cards[index] = verdict;
  return { ...draft, cards };
}

/**
 * Value a choice field submits; undefined when nothing is chosen on a single-answer field.
 * A typed "Other" answer that equals an offered option's value counts as that
 * option (omp rejects it as a repeat otherwise) and is dropped when only a
 * disabled option has that value; repeated values are sent once.
 */
export function choiceValue(field: ChoiceField, checked: readonly number[], other?: string): FormValue | undefined {
  const typed = field.other ? other?.trim() : undefined;
  const values: string[] = [];
  field.options.forEach((option, index) => {
    if (checked.includes(index) && !option.disabled && !values.includes(option.value)) values.push(option.value);
  });
  const same = typed ? field.options.filter((option) => option.value === typed) : [];
  const extra = typed && (same.length === 0 || same.some((option) => !option.disabled)) ? typed : undefined;
  if (!isArrayChoice(field)) return extra ?? values[0];
  if (extra !== undefined && !values.includes(extra)) values.push(extra);
  return values;
}

/** What a typed "Other" answer will do when it repeats an offered option; undefined when it is plain text. */
export function otherNote(field: ChoiceField, text: string): string | undefined {
  const typed = text.trim();
  if (!field.other || !typed) return undefined;
  const same = field.options.filter((option) => option.value === typed);
  if (same.length === 0) return undefined;
  return same.every((option) => option.disabled)
    ? "That option is not available, so this answer is not sent."
    : "Same as an offered option, so it counts as that option.";
}

/** A number for non-empty numeric `number`/`range` inputs, else the text. */
export function textValue(field: TextField, text: string): FormValue {
  if ((field.type === "number" || field.type === "range") && text.trim() !== "") {
    const number = Number(text);
    if (Number.isFinite(number)) return number;
  }
  return text;
}


function validUrl(text: string): boolean {
  try {
    new URL(text);
    return true;
  } catch {
    return false;
  }
}

/** Why `value` is not an acceptable answer for `field` (omp flags these but still submits). */
export function fieldError(field: FormField, value: FormValue | undefined): string | undefined {
  if (field.kind === "choice") {
    const empty = value === undefined || (Array.isArray(value) && value.length === 0);
    if (!field.required || !empty) return undefined;
    return isArrayChoice(field) ? "Select at least one" : "Required";
  }
  const text = value === undefined ? "" : String(value);
  if (text.trim() === "") return field.required ? "Required" : undefined;
  if (field.type === "number" || field.type === "range") {
    const number = Number(text);
    if (!Number.isFinite(number)) return "Enter a number";
    if (field.min !== undefined && number < field.min) return `Must be at least ${field.min}`;
    if (field.max !== undefined && number > field.max) return `Must be at most ${field.max}`;
  }
  if (field.minLength !== undefined && text.length < field.minLength) return `Needs at least ${field.minLength} characters`;
  if (field.maxLength !== undefined && text.length > field.maxLength) return `At most ${field.maxLength} characters`;
  if (field.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(text)) return "Enter an email address";
  if (field.type === "url" && !validUrl(text)) return "Enter a full URL";
  return undefined;
}

/** The value field `index` submits from the draft. */
export function draftValue(form: AskForm, draft: FormDraft, index: number): FormValue | undefined {
  const field = form.fields[index]!;
  if (field.kind === "text") return textValue(field, draft.text[index] ?? field.value);
  return choiceValue(field, draft.checked[index] ?? [], draft.other[index]);
}

/** Rule problems by field index, for the fields that have a name (the only ones submitted). */
export function formProblems(form: AskForm, draft: FormDraft): Record<number, string> {
  const out: Record<number, string> = {};
  form.fields.forEach((field, index) => {
    if (!field.name) return;
    const error = fieldError(field, draftValue(form, draft, index));
    if (error) out[index] = error;
  });
  return out;
}

/**
 * The `data` omp reads: hidden inputs, then each named field (later fields of
 * one name replace earlier ones, as in HTML form data), then each swiped
 * named card. Radios, single checkboxes and single selects give their value
 * (left out when nothing is chosen); checkbox groups and multi-selects an
 * array; text fields their text (a number for number/range inputs). A null
 * prototype keeps a control named `__proto__` an ordinary key.
 */
export function formData(form: AskForm, draft: FormDraft): FormDataValues {
  const data: FormDataValues = Object.create(null);
  for (const [name, value] of form.hidden) data[name] = value;
  form.fields.forEach((field, index) => {
    if (!field.name) return;
    const value = draftValue(form, draft, index);
    if (value !== undefined) data[field.name] = value;
  });
  form.cards.forEach((card, index) => {
    if (!card.name) return;
    const verdict = draft.cards[index];
    if (verdict !== undefined) data[card.name] = verdict;
  });
  return data;
}

/** The question a named field answers: its label, else the text above it, else its section title, else a lone option, else its name. */
export function fieldQuestions(form: AskForm): Map<FormField, string> {
  const questions = new Map<FormField, string>();
  for (const section of form.sections) {
    const title = spansText(section.title);
    let caption = "";
    for (const block of section.blocks) {
      if (block.kind === "field") {
        const field = block.field;
        const own = spansText(field.label);
        const lone = field.kind === "choice" && field.options.length === 1 ? spansText(field.options[0]!.label) : "";
        questions.set(field, flattenLine(own || caption || title || lone || field.name));
        caption = "";
        continue;
      }
      caption = block.kind === "text" ? spansText(block.spans) : "";
    }
  }
  return questions;
}

/** A card's question: its first text block, else its first picture's alt text, else its name. */
export function cardQuestion(card: SwipeCard): string {
  const title = card.blocks.find((block) => block.kind === "text");
  if (title?.kind === "text") return flattenLine(spansText(title.spans));
  for (const block of card.blocks) {
    if ((block.kind === "image" || block.kind === "svg") && block.alt) return flattenLine(block.alt);
  }
  return card.name;
}
