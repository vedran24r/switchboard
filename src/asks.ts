import { execFileSync } from "node:child_process";
import { OWN_TMUX } from "./tmux.ts";

/**
 * "Is this session waiting on Vedran, and what are the likely answers?" for the popup's quick replies.
 *  - permission: Claude Code's own dialog on screen ("Do you want to…? 1. Yes 2. … 3. No"): answered by
 *    pressing the option's number key.
 *  - question: its last message asks something ("Reply \"2\" to file it", numbered choices, "…?"):
 *    answered by typing the text, exactly like a typed reply.
 * Nothing here sends anything; the map only shows buttons, and sending happens on Vedran's click.
 */

export interface AskOption { label: string; send?: string; key?: string }
/** `note`: shown instead of buttons when the options can't be guessed (several open questions). */
/** `picker`: Claude Code's AskUserQuestion picker (from the transcript, or seen on its screen). `questions`: the whole
 * picker from the transcript, so the page can draw the answer form in its "Waiting on you" card too. */
export interface PickerQuestion { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] }
/** `fill`: numbered questions from its last message ("1. How many…", "2. Does X run…?"), each answered in your own words. */
/** `tool`/`detail`: a permission dialog's title ("Bash command") and body (the command and its description), from the screen. */
export interface Ask { kind: "permission" | "question"; options: AskOption[]; note?: string; question?: string; picker?: boolean; questions?: PickerQuestion[]; fill?: string[]; tool?: string; detail?: string }

/**
 * Claude Code's startup trust prompts: "Do you trust this folder" (first run in a folder) and "Adding a new directory …
 * Yes, add it" (each `--add-dir` it hasn't seen, asked again every session since 2.1.33x). Both: Down, Enter = yes.
 * Until it's answered the session isn't in the registry.
 */
export const TRUST_PROMPT = /trust this folder|Adding a new directory:/i;
/**
 * Claude Code's startup InvalidSettingsDialog: "Settings Warning" (rules it skipped, e.g. a remote managed `mcp__*` allow;
 * `❯ 1. Continue / 2. Fix with Claude / 3. Exit and fix manually`) or "Settings Error" (whole files skipped). Neither
 * has an "Enter to confirm" footer.
 */
export const SETTINGS_WARNING = /^\s*Settings Warning\s*$/m;
/** The cursor is on "1. Continue" (start with the invalid values skipped; they're already ignored). */
export const ON_CONTINUE = /❯\s*1\.\s*Continue\s*$/m;
/**
 * A Settings Warning that is only about allow rules in the organization's remote managed settings, with Continue selected:
 * nobody on this Mac can fix those, and a skipped allow rule only means more asking. False if any other source (your own
 * settings files) or any other kind of value (a deny rule, a hook) is listed too.
 */
export function managedAllowWarning(screen: string): boolean {
  if (!SETTINGS_WARNING.test(screen) || !ON_CONTINUE.test(screen)) return false;
  const lines = screen.split("\n").map((l) => l.trimEnd()).filter(Boolean);
  const start = lines.findIndex((l) => /^\s*Settings Warning$/.test(l)) + 1, end = lines.findIndex((l) => /^\s*The values listed above/.test(l));
  if (end <= start) return false;
  // A source ("remote managed settings", or a file's path), its values as "└ key: …", wrapped text indented further.
  const list = lines.slice(start, end), indent = (l: string) => l.search(/\S/), isValue = (l: string) => /^\s*[└├]/.test(l);
  const values = list.filter(isValue), sources = list.filter((l) => !isValue(l) && indent(l) <= indent(list[0]));
  return values.length > 0 && values.every((l) => /^\s*[└├]\s*permissions\.allow\b/.test(l)) && sources.every((l) => l.trim() === "remote managed settings");
}
const SETTINGS_DIALOG = /^\s*Settings (Warning|Error)\s*$/m;

/**
 * A startup dialog (trust/add-dir prompt, Settings Warning/Error) is what a pane shows: one of them in its last 25 lines
 * and no input box (a `❯` line right under a rule). Text typed into one is lost and its Enter answers the dialog, so
 * `say()` refuses instead. The input-box check keeps a reply that merely mentions "trust this folder" from blocking it.
 */
export function startupDialogOnScreen(screen: string): "trust" | "settings" | undefined {
  const lines = screen.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const isRule = (l: string) => /^[─━]{8,}/.test(l.trim());
  if (lines.some((l, i) => i > 0 && /^❯(?:[\s\u00a0]|$)/.test(l) && isRule(lines[i - 1]))) return;
  const tail = lines.slice(-25).join("\n");
  return TRUST_PROMPT.test(tail) ? "trust" : SETTINGS_DIALOG.test(tail) ? "settings" : undefined;
}

const clean = (s: string) => s.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
/** Button text: at most `n` characters, cut at a word. */
const short = (s: string, n = 48) => s.length <= n ? s : s.slice(0, n).replace(/\s+\S*$/, "") + "…";
const NUMBERED = /^(?:[-*•]\s*)?(\d{1,2})[.)]\s+(.{2,200})$/;
const CHOICE_CUE = /\?|\b(which|choose|pick|option|options|select|prefer|want me to)\b/i;
/** A numbered item that asks something even without a "?": "How many installs so far (KR1.2)." */
const ASKS = /^(?:\*\*)?(how|what|which|who|whom|when|where|why|does|do|did|is|are|was|were|can|could|should|would|will|has|have)\b/i;
/** The line before a numbered block saying the items are for you to fill in: "Numbers to fill in:", "Questions for you:". */
const FILL_CUE = /\b(fill in|to fill|questions? for you|need from you|only you know|please answer|answer these|open questions)\b/i;
/** Words "reply X" may name without quotes; anything else needs quotes ("Here's a reply you could post" isn't an answer). */
const BARE_ANSWER = /^(\d{1,2}|[a-d]|yes|no|y|n|go|ok|okay|continue|proceed|skip|stop|cancel|both|all|none|done)$/i;
/** Lead-ins dropped from the two sides of "A, or B?" so the button reads as the answer. */
const LEAD_IN = /^(?:so\s+|and\s+|or\s+)?(?:do you want(?: me)?(?: to)?|would you (?:like|rather|prefer)(?: me)?(?: to)?|want(?: me to)?|should (?:I|we)|shall (?:I|we)|can I|ok to|okay to|is it|you want(?: me)?(?: to)?)\s+/i;

/** "Want it committed, or left as a working note?" → the two answers. Undefined when it isn't an either/or. */
function eitherOr(question: string): AskOption[] | undefined {
  const q = clean(question).replace(/\?+\s*$/, "");
  const sentence = q.split(/(?<=[.!:])\s+/).at(-1) ?? q;
  const m = sentence.match(/^(.*\S),?\s+or\s+(.+)$/i);
  if (!m) return;
  const side = (s: string) => s.replace(LEAD_IN, "").replace(/^(?:it|them|this|that)\s+(?=\S)(?!one\b)/i, "").replace(/[,.;]+$/, "").trim();
  let a = side(m[1]); const b = side(m[2]);
  if (/^(not|no|so|more|less|anything else|something else|what|later)$/i.test(b) || b.length < 3 || /\bor\b/i.test(b)) return;
  const options: AskOption[] = [];
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  if (/^(that|this|it|them|those|these)$/i.test(a)) options.push({ label: `Yes, do ${a.toLowerCase()}`, send: `Yes, do ${a.toLowerCase()}.` });
  else if (a.length >= 2) options.push({ label: short(cap(a)), send: cap(a) });
  else return;
  options.push({ label: short(cap(b)), send: cap(b) });
  return options;
}

/** Options from a message's text. Undefined when it doesn't look like a question. */
export function askFromText(text: string | undefined): Ask | undefined {
  if (!text) return;
  const tail = text.trim().slice(-1500);
  const lastLines = tail.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith(">")).slice(-12);
  const options: AskOption[] = [];
  const seen = new Set<string>();
  const add = (o: AskOption) => { const k = (o.send ?? o.key ?? "").toLowerCase(); if (k && !seen.has(k)) { seen.add(k); options.push(o); } };

  // Numbered choices: the last numbered block, with a choice cue right before it ("Which one?") or after it.
  // Items that are questions themselves ("2. Will X allow Y?") are things to answer, not answers to pick.
  let end = -1;
  for (let i = lastLines.length - 1; i >= 0 && end < 0; i--) if (NUMBERED.test(lastLines[i])) end = i;
  let numberedQuestions = 0, fill: string[] = [];
  if (end >= 0) {
    let start = end;
    while (start > 0 && NUMBERED.test(lastLines[start - 1])) start--;
    const items = lastLines.slice(start, end + 1).map((l) => l.match(NUMBERED)!);
    const fillIn = FILL_CUE.test(lastLines[start - 1] ?? "");
    const asking = items.filter((m) => fillIn || /\?\s*$/.test(clean(m[2])) || ASKS.test(clean(m[2])));
    numberedQuestions = asking.length;
    if (numberedQuestions >= 2) fill = items.map((m) => `${m[1]}. ${clean(m[2])}`);
    // The cue is the line right before ("Which one?", "Options:") or right after naming the numbers ("Which one?",
    // "Pick a number"). A question further down doesn't make a list of findings into a menu.
    const cue = CHOICE_CUE.test(lastLines[start - 1] ?? "") || /^options?\s*:/i.test(lastLines[start - 1] ?? "") ||
      /\b(which|pick|choose|option|number)\b/i.test(lastLines[end + 1] ?? "");
    if (cue && numberedQuestions === 0) for (const m of items) add({ label: short(`${m[1]}. ${clean(m[2])}`), send: m[1] });
  }
  // Explicit instructions: Reply "2" / reply yes / say "go", plus other quoted choices in that sentence
  // ('Reply "2" to file it, or "1" to just fix it'). Bold/italic markers don't count ("Reply **2** here").
  const plain = tail.replace(/\*\*|__/g, "");
  for (const sentence of plain.split(/(?<=[.!?])\s+|\n/)) {
    if (!/\b(reply|answer|say|type)\b/i.test(sentence)) continue;
    const bare = sentence.match(/\b(?:reply|answer|say|type)\s+(?:with\s+)?([\w-]{1,20})\b/i)?.[1];
    if (bare && BARE_ANSWER.test(bare)) add({ label: bare, send: bare });
    for (const m of sentence.matchAll(/["“`]([\w-]{1,20})["”`]/g)) add({ label: m[1], send: m[1] });
  }
  // The question it ends on: the last line, or a question just before a closing line or two ("Here's a reply you could post:").
  const isQ = (l: string) => /\?\s*[)\]"”'*]*\s*$/.test(l);
  const last = lastLines.slice(-3).reverse().find(isQ) ?? "";
  const endsWithQuestion = !!last;
  const waiting = waitingOnYou(tail);
  if (!options.length && endsWithQuestion) for (const o of eitherOr(last.split(/(?<=[.!])\s+/).filter(isQ).at(-1) ?? last) ?? []) add(o);
  if (/\b(yes\s*\/\s*no|y\s*\/\s*n)\b/i.test(tail) || ((endsWithQuestion || waiting) && !options.length && numberedQuestions < 2)) {
    add({ label: "Yes", send: "yes" }); add({ label: "No", send: "no" });
  }
  if (!options.length && numberedQuestions >= 2)
    return { kind: "question", options: [], note: `It asked ${numberedQuestions} questions: answer them in the reply box.`, fill };
  if (!options.length && !endsWithQuestion && !waiting) return;
  return { kind: "question", options: options.slice(0, 8) };
}

/**
 * "It's waiting for your go" without ending on a question: a bold question or a "Decision for you:" line
 * mid-reply, "I need your yes before I touch…", "I haven't moved them yet" + "Proposed:", "Permission to …".
 * Kept narrow on purpose: a report that merely mentions approvals shouldn't light up the "?".
 */
export function waitingOnYou(text: string): boolean {
  const lines = text.split("\n").map((l) => l.trim());
  // A question set in bold on its own ("**Move A and B to Done?**"), or a decision/OK/question heading.
  if (lines.some((l) => /^\*\*[^*]{4,200}\?\*\*/.test(l))) return true;
  if (lines.some((l) => /^(?:[-*]\s*)?\**\s*(?:decision for you|needs your (?:ok|okay|yes|go|approval)|question for you|permission to\b)/i.test(l))) return true;
  const flat = text.replace(/\*\*|__|`/g, "");
  if (/(?<!n't |not |no )\b(?:need|needs|still need|waiting (?:for|on)|wait for)\s+(?:your|vedran's|his)\s+(?:own\s+)?(?:yes|ok|okay|go|go-ahead|approval|permission|sign-off|confirmation|decision)\b/i.test(flat)) return true;
  if (/\bI've asked (?:you|him)\b/i.test(flat)) return true;
  // "I haven't moved them yet" only counts together with a proposal or a direct question to you.
  const notYet = /\bhaven't\s+(?:\w+\s+){0,2}?(?:moved|pushed|created|filed|merged|changed|deleted|deployed|sent|posted|run|touched|opened|closed|updated)\b[^.\n]{0,80}\byet\b/i.test(flat);
  const proposal = /^(?:[-*]\s*)?(?:proposed|proposal|suggested)\s*:/im.test(flat) || /\b(?:should|shall|can|may) I\b[^.?\n]*\?|\b(?:do you want|want me to|ok to|okay to)\b[^.?\n]*\?/i.test(flat);
  return notYet && proposal;
}

/**
 * AskUserQuestion still waiting: Claude Code shows its own picker, where the number keys choose. One question with
 * one answer → a button per option (presses its number). Several questions or multi-select → no buttons, a note.
 */
export function askFromQuestion(input: any): Ask | undefined {
  const qs = Array.isArray(input?.questions) ? input.questions : [];
  if (!qs.length) return;
  const q = qs[0];
  const questions: PickerQuestion[] = qs.map((x: any) => ({
    question: String(x?.question ?? ""), ...(x?.header ? { header: String(x.header) } : {}), ...(x?.multiSelect ? { multiSelect: true } : {}),
    options: (Array.isArray(x?.options) ? x.options : []).map((o: any) => ({ label: String(o?.label ?? ""), ...(o?.description ? { description: String(o.description) } : {}) })),
  }));
  if (qs.length > 1 || q.multiSelect)
    return { kind: "question", options: [], picker: true, questions, question: clean(String(q.question ?? "")), note: `It's asking ${qs.length > 1 ? `${qs.length} questions` : "a pick-several question"} in its picker: answer in the form above, or in the Terminal tab.` };
  const options = (Array.isArray(q.options) ? q.options : []).slice(0, 9).map((o: any, i: number) => ({ label: short(`${i + 1}. ${clean(String(o.label ?? ""))}`), key: String(i + 1) }));
  return { kind: "permission", options, picker: true, questions, question: clean(String(q.question ?? "")) };
}

/** Options from Claude Code's permission dialog as shown on the terminal screen; an open question picker is a note. */
export function askFromScreen(screen: string): Ask | undefined {
  if (parsePicker(screen)) return { kind: "question", options: [], picker: true, note: "A question picker is open in its terminal: answer it in the Terminal tab." };
  const lines = screen.split("\n").map((l) => l.replace(/\s+$/, "")).filter((l) => l.trim());
  const tail = lines.slice(-20);
  if (!tail.some((l) => /Do you want|Would you like|permission|Allow/i.test(l))) return;
  const options: AskOption[] = [];
  for (const line of tail) {
    const m = line.match(/^\s*(?:[❯›>]\s*)?(\d)\.\s+(.+)$/);
    if (m) options.push({ label: `${m[1]}. ${clean(m[2]).slice(0, 60)}`, key: m[1] });
  }
  return options.length ? { kind: "permission", options, ...permissionText(tail) } : undefined;
}

/**
 * What the dialog asks about: the lines between its top rule (or 12 lines up) and "Do you want…". The first is the
 * title ("Bash command"), the rest the command and its description, kept as drawn (a box's │ edges dropped).
 */
function permissionText(tail: string[]): { question?: string; tool?: string; detail?: string } {
  const q = tail.findLastIndex((l) => /Do you want|Would you like/i.test(l));
  if (q < 0) return {};
  let top = q - 1;
  while (top >= 0 && q - top <= 12 && !/^[\s╭╰]*[─━]{8,}/.test(tail[top]) && !/^\s*(?:[❯›>]\s*)?\d\.\s/.test(tail[top])) top--;
  const body = tail.slice(top + 1, q).map((l) => l.replace(/^\s*│ ?/, "").replace(/\s*│\s*$/, "")).filter((l) => l.trim());
  const indent = Math.min(...body.slice(1).map((l) => l.match(/^\s*/)![0].length));
  return {
    question: tail[q].replace(/^\s*│?\s*/, "").trim(),
    ...(body[0] ? { tool: body[0].trim() } : {}),
    ...(body.length > 1 ? { detail: body.slice(1).map((l) => l.slice(indent).trimEnd()).join("\n").slice(0, 1200) } : {}),
  };
}

/** The option keys a permission dialog on this screen offers ("1", "2", …), empty when none is showing. */
export const permissionKeys = (screen: string): string[] => {
  const ask = askFromScreen(screen);
  return ask?.kind === "permission" && !ask.picker ? ask.options.map((o) => o.key!).filter(Boolean) : [];
};

export function captureScreen(tmux: string): string {
  const name = tmux.split(":")[0];
  try {
    return execFileSync("tmux", [...OWN_TMUX, "capture-pane", "-p", "-t", `=${name}:`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

/**
 * Claude Code's AskUserQuestion picker as `capture-pane -p` shows it (2.1.300): a tab bar ("←  ☐ Color  ☒ Size  ✔ Submit  →";
 * just " ☐ Plan" for one single-select question; the current tab differs only by colour), the question, then "❯ 1. Red" /
 * "  2. Green" rows (descriptions indented under them), "N. Type something." (the free-text row), and for multiSelect
 * "[ ]"/"[✔]" boxes plus a "Next" (or, on the last question, "Submit") row. The last step is "Review your answers" with
 * "→ answer" lines and "❯ 1. Submit answers". Undefined when no picker is on screen.
 */
export interface PickerRow { n?: number; label: string; checked?: boolean; cursor: boolean }
export interface PickerScreen {
  tabs: { label: string; done: boolean }[]; title: string; review: boolean; rows: PickerRow[]; answers: string[]; incomplete: boolean;
  /** The picker is taller than the pane, so its top (tab bar, maybe the start of the question) is off screen: `tabs` is
   * empty and `title` is only the visible end of the question ("" if none of it shows). */
  cut?: boolean;
}
const TAB_BAR = /^\s*(?:←\s+)?[☐☒]\s\S/;
const ROW = /^(❯ | {2})(\d+)\.\s(?:\[([ ✔])\]\s)?(.*)$/;
const unbox = (l: string) => l.replace(/^\s*│\s?/, "").trim();

/**
 * The redrawn picker (seen in 2.1.347, studied in 2.1.358, 2026-12-30): under a rule, "  Ask · Header" for one question or
 * "  Ask  Color ✔   Sizes   Submit" (✔ = answered; wraps in a narrow pane), everything two columns further in, no blank line
 * between question and options, "N. Type something else", a lowercase footer that changes with the row. The review step
 * lists "Header:  answer" (wrapped under the answer, or "Not answered") over "1. Submit answers" / "2. Cancel". Taller than
 * the pane: the top is gone and " ↑ N more lines" sits above the footer, over the last row.
 */
const ASK_HEADER = /^ {2}Ask(?: · | {2})\S/;
const ASK_ROW = /^( {2}❯ | {4})(\d+)\.\s(?:\[([ ✔])\]\s)?(.*)$/;
const ASK_NEXT = /^( {2}❯ | {4}) {3}(Next|Submit)$/;
function parseAskPicker(lines: string[]): PickerScreen | undefined {
  // The footer (it may wrap) is the last thing on screen.
  const foot = lines.filter((l) => l.trim()).slice(-4).join(" ").replace(/\s+/g, " ");
  if (!/(?:enter to (?:select|submit|confirm)|space to toggle)\b.*\besc to cancel\b/.test(foot)) return;
  const at = lines.findLastIndex((l, i) => i > 0 && ASK_HEADER.test(l) && /^[─━]{8,}/.test(lines[i - 1]));
  let rest = lines, tabs: PickerScreen["tabs"] = [];
  if (at >= 0) {
    let end = at + 1;
    while (end < lines.length && lines[end].trim()) end++;
    const head = lines.slice(at, end).join("   ").replace(/^ {2}Ask/, "");
    const parts = head.startsWith(" · ") ? [head.slice(3)] : head.trim().split(/\s{2,}/).slice(0, -1); // the last tab is Submit
    tabs = parts.map((t) => ({ label: t.replace(/\s*✔$/, "").trim(), done: /✔$/.test(t.trim()) }));
    rest = lines.slice(end);
  }
  const rows: PickerRow[] = [];
  for (const l of rest) {
    const m = l.match(ASK_ROW), next = l.match(ASK_NEXT);
    if (m) rows.push({ n: Number(m[2]), label: m[4].trim(), checked: m[3] === undefined ? undefined : m[3] === "✔", cursor: m[1] === "  ❯ " });
    else if (next) rows.push({ label: next[2], cursor: next[1] === "  ❯ " });
  }
  const first = rest.findIndex((l) => ASK_ROW.test(l)), above = first < 0 ? [] : rest.slice(0, first);
  const review = rows[0]?.n === 1 && rows[0].label === "Submit answers" && (rows.length === 1 || (rows.length === 2 && rows[1].label === "Cancel"));
  // Without the header, only what no permission dialog has: the free-text row, a Next/Submit row, the review step, or
  // the free-text row being typed in with the top scrolled away.
  if (at < 0 && !review && !rows.some((r) => r.label === "Type something else" || r.n === undefined) &&
    !(/ctrl\+g to edit/.test(foot) && rest.some((l) => /^ ↑ \d+ more lines?$/.test(l)))) return;
  const cut = at < 0 ? { cut: true } : {};
  if (!review) return { tabs, title: above.map(unbox).filter(Boolean).join(" "), review, rows, answers: [], incomplete: false, ...cut };
  const answers: string[] = [];
  for (const l of above) {
    const m = l.match(/^ {2}(\S.*?):\s{2,}(\S.*)$/);
    if (m) answers.push(m[2].trim());
    else if (l.trim() && answers.length) answers[answers.length - 1] += " " + l.trim(); // a wrapped answer
  }
  return { tabs, title: "Review your answers", review, rows, answers, incomplete: answers.includes("Not answered"), ...cut };
}

export function parsePicker(screen: string): PickerScreen | undefined {
  const lines = screen.split("\n").map((l) => l.replace(/\s+$/, ""));
  return parseAskPicker(lines) ?? parseOldPicker(lines);
}

/** The picker as 2.1.300 drew it (the comment above PickerRow); sessions started before an update still do. */
function parseOldPicker(lines: string[]): PickerScreen | undefined {
  let at = -1;
  for (let i = lines.length - 1; i >= 0 && at < 0; i--) if (TAB_BAR.test(lines[i])) at = i;
  let tabs: PickerScreen["tabs"] = [], title = "", rest: string[], cut = false;
  if (at >= 0) {
    rest = lines.slice(at + 1);
    if (!rest.some((l) => /Enter to select|Submit answers/.test(l))) return;
    tabs = [...lines[at].matchAll(/([☐☒✔])\s(.+?)(?=\s{2,}|\s*→|$)/g)].filter((m) => m[1] !== "✔").map((m) => ({ label: m[2].trim(), done: m[1] === "☒" }));
    // The question: a long one wraps and is drawn in a quote box ("│ D1: Where should…" / "│ …the rest", seen 2026-11-02).
    const start = rest.findIndex((l) => l.trim()), titleLines: string[] = [];
    for (let i = Math.max(start, 0); i < rest.length && rest[i].trim(); i++) titleLines.push(unbox(rest[i]));
    title = titleLines.join(" ").trim();
  } else {
    // A picker taller than the pane (long question and descriptions in a short pane, e.g. one Pocket fitted to a phone)
    // is drawn with its top scrolled away, and there's no scrollback to read it from (2026-11-12). Still a picker if the
    // footer, numbered rows and "Type something." or "Chat about this" show; the question is the lines right above
    // row 1 (boxed or not), if any. The review step is known by "Ready to submit your answers?" and its Submit row.
    rest = lines;
    const submitRow = rest.some((l) => ROW.exec(l)?.[4].trim() === "Submit answers");
    if (submitRow && rest.some((l) => /Ready to submit your answers\?/.test(l))) title = "Review your answers";
    else if (!rest.some((l) => /Enter to select/.test(l)) || !rest.some((l) => /^(Type something\.|Chat about this)$/.test(ROW.exec(l)?.[4].trim() ?? ""))) return;
    else {
      const first = rest.findIndex((l) => ROW.test(l));
      let i = first - 1;
      while (i >= 0 && !rest[i].trim()) i--;
      const titleLines: string[] = [];
      for (; i >= 0 && rest[i].trim(); i--) titleLines.unshift(unbox(rest[i]));
      title = titleLines.join(" ").trim();
    }
    cut = true;
  }
  const rows: PickerRow[] = [], answers: string[] = [];
  for (const l of rest) {
    // Rows start at column 0 ("❯ " or two spaces); descriptions and wrapped lines are indented further.
    const m = l.match(ROW);
    if (m) { rows.push({ n: Number(m[2]), label: m[4].trim(), checked: m[3] === undefined ? undefined : m[3] === "✔", cursor: m[1] === "❯ " }); continue; }
    const next = l.match(/^(❯ | {2})\s+(Next|Submit)$/);
    if (next) { rows.push({ label: next[2], cursor: next[1] === "❯ " }); continue; }
    const a = l.match(/^\s*→\s+(.*)$/);
    if (a) answers.push(a[1].trim());
  }
  return { tabs, title, review: title === "Review your answers", rows, answers, incomplete: rest.some((l) => /not answered all questions/.test(l)), ...(cut ? { cut } : {}) };
}

/**
 * Text sitting unsent in Claude Code's input box, from `capture-pane -e`: the `❯` line right under a rule, down to the
 * next rule. Claude's own grey suggestion is drawn dim (ESC[2m) and doesn't count. Typing /handoff onto a draft would
 * send "<draft>/handoff" as one ordinary message (2026-12-09), so the handoff waits for an empty box.
 */
export function inputDraft(ansi: string): string {
  const lines = ansi.split("\n"), plain = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "");
  const isRule = (l: string) => /^[─━]{8,}/.test(plain(l).trim());
  for (let i = lines.length - 1; i > 0; i--) {
    if (!/^❯(?:[\s\u00a0]|$)/.test(plain(lines[i])) || !isRule(lines[i - 1])) continue;
    const parts: string[] = [];
    for (let k = i; k < lines.length && !isRule(lines[k]); k++) parts.push(k === i ? lines[k].replace(/^.*?❯/, "") : lines[k]);
    return parts.join("\n").replace(/\x1b\[2m[\s\S]*?(?:\x1b\[(?:0|22)?m|$)/g, "").replace(/\x1b\[[0-9;]*m/g, "").replace(/\u00a0/g, " ").trim();
  }
  return "";
}
