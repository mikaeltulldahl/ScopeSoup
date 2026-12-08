// Makes text that Scope Soup did not write (agent summaries, findings, issue text) inert on the
// host. The text still reads the same to a person; invisible characters stop GitHub from
// acting on it.

import { hostImageText } from "../core/media.ts";

const ZWSP = "\u200b";

const CLOSING_KEYWORD = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b/gi;

/**
 * Breaks GitHub's closing keywords (so "Fixes #3" in a pull request description cannot close
 * anything) and @-mentions (so nobody is notified). A zero-width space goes after the first
 * letter of a keyword and after an "@" that is followed by a letter or digit. An image an agent attached
 * (`![alt](media/name)`) is named "image on the board" instead.
 */
export function inertText(text: string): string {
  // An agent's image reference becomes words: no picture, and no path to one, leaves this machine through a host.
  return hostImageText(text)
    .replace(CLOSING_KEYWORD, (word) => `${word.slice(0, 1)}${ZWSP}${word.slice(1)}`)
    .replace(/@(?=[\p{L}\p{N}])/gu, `@${ZWSP}`);
}

/** Text a host gives back that `inertText` made inert, as it was meant: without the invisible characters that break a keyword or a mention. */
export function plainText(text: string): string {
  return text.replaceAll(ZWSP, "");
}

/** A file name for use inside a code span: no backticks, no live mention. */
export function inertFile(file: string): string {
  return inertText(file.replaceAll("`", ""));
}

/** Text with every hidden mark of Scope Soup's (`<!-- scopesoup:... -->`) taken out, so text from agents cannot pose as one. */
export function withoutMarks(text: string): string {
  return text.replace(/<!--\s*scopesoup:[\s\S]*?-->/gi, "").replace(/\n{3,}/g, "\n\n").trim();
}

// --- text that moves between hosts: code is kept as it is ---

/** A stretch of text, and whether it is code (a fenced block or an inline span, with its delimiters) that a host shows as it is. */
export interface TextPiece {
  code: boolean;
  text: string;
}

/** The backtick runs of a line, from `from`: where the first run of exactly `n` backticks starts, or -1. */
function findRun(line: string, from: number, n: number): number {
  for (let at = from; at < line.length; at++) {
    if (line[at] !== "`") continue;
    let run = 1;
    while (line[at + run] === "`") run += 1;
    if (run === n) return at;
    at += run - 1;
  }
  return -1;
}

/**
 * The inline code spans of ordinary lines. Only what no host could read otherwise counts as code: a span opens and closes on one line
 * with runs of the same length, not after a backslash, not inside an unclosed `<...`, and without a `|` (a table splits its cells
 * before it reads spans). A backtick run with no such partner is plain text, and so is the rest of its paragraph, since it can pair with one
 * on a later line. Raw HTML has no spans up to a blank line, or at all after a tag like `pre` (`raw`). A doubt makes the text plain, which
 * is made inert.
 */
function spans(text: string, raw: boolean): TextPiece[] {
  const pieces: TextPiece[] = [];
  const add = (code: boolean, piece: string): void => void (piece && pieces.push({ code, text: piece }));
  let doubt = raw;
  for (const line of text.split(/(?<=\n)/)) {
    if (line.trim() === "") doubt = raw;
    else if (HTML_LINE.test(line)) doubt = true;
    let at = 0;
    let from = 0;
    while (at < line.length) {
      if (line[at] === "\\") {
        at += 2;
        continue;
      }
      if (line[at] !== "`") {
        at += 1;
        continue;
      }
      let run = 1;
      while (line[at + run] === "`") run += 1;
      const close = findRun(line, at + run, run);
      const before = line.slice(0, at);
      const inTag = before.lastIndexOf("<") >= 0 && before.indexOf(">", before.lastIndexOf("<")) < 0;
      if (close < 0) doubt = true;
      if (doubt || inTag || line.slice(at, close + run).includes("|")) {
        at += run;
        continue;
      }
      add(false, line.slice(from, at));
      add(true, line.slice(at, close + run));
      at = close + run;
      from = at;
    }
    add(false, line.slice(from));
  }
  return pieces;
}

/** Not indented: one in a list ends with its list item, whether or not it was closed. */
const FENCE_OPEN = /^(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
/** A line that starts raw HTML, which a host reads without Markdown until a blank line, and with some tags (`pre`, a comment) until their end. */
const HTML_LINE = /^ {0,3}<[A-Za-z/!?]/;
const HTML_RAW = /^ {0,3}<(?:pre|script|style|textarea|!--|\?|!\[CDATA\[|![A-Za-z])/i;

/**
 * The text as pieces of code and of anything else, put together again it is the text. Code is a fenced block (up to a closing fence of the
 * same kind and at least the same length) and an inline span (`spans`). What would not be read as code with certainty is not code:
 * an unclosed fence, one inside a quote or a list, one after raw HTML, or a span that could be cut by a table or a tag. Those pieces
 * are made inert by the callers, so a doubt costs a few invisible characters in a text and never lets a mention through.
 */
export function splitCode(text: string): TextPiece[] {
  const pieces: TextPiece[] = [];
  const add = (each: TextPiece): void => {
    const last = pieces.at(-1);
    if (!each.text) return;
    if (last && last.code === each.code) last.text += each.text;
    else pieces.push({ ...each });
  };
  let plain = "";
  let htmlRaw = false;
  const flush = (): void => {
    for (const each of spans(plain, htmlRaw)) add(each);
    plain = "";
  };
  let fence: { char: string; length: number; text: string } | undefined;
  let htmlBlock = false;
  for (const raw of text.split(/(?<=\n)/)) {
    const line = raw.replace(/\r?\n$/, "");
    if (fence) {
      fence.text += raw;
      const close = FENCE_CLOSE.exec(line);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
        add({ code: true, text: fence.text });
        fence = undefined;
      }
      continue;
    }
    if (line.trim() === "") htmlBlock = false;
    const open = FENCE_OPEN.exec(line);
    if (open && !htmlRaw && !htmlBlock && !(open[1]![0] === "`" && open[2]!.includes("`"))) {
      flush();
      fence = { char: open[1]![0]!, length: open[1]!.length, text: raw };
      continue;
    }
    if (HTML_RAW.test(line)) htmlRaw = true;
    else if (HTML_LINE.test(line)) htmlBlock = true;
    plain += raw;
  }
  // A fence that never closes is not code here: its lines go through as ordinary text.
  if (fence) plain += fence.text;
  flush();
  return pieces;
}

const ISSUE_NUMBER = /(?<![\p{L}\p{N}_&]|\]\()#(?=\d)|(?<![\p{L}\p{N}_])(gh-)(?=\d)/giu;
const ADDRESS = /(\bhttps?:\/\/[^\s)>\]]+)/g;

/**
 * Plain text with no reference to an issue of the host: a `#12` and a `GH-12` get an invisible character after the `#` or the dash, so
 * GitHub links them to nothing, and the text reads the same. A `#` after a letter, digit or `&` (an address's fragment, an entity,
 * `owner/name#12`, which names its repository) and a web address are left alone. Code is not looked at: use `withoutIssueLinks`.
 */
function plainNumbers(text: string): string {
  return text.split(ADDRESS).map((part, index) => (index % 2 === 1 ? part : part.replace(ISSUE_NUMBER, (match) => `${match}${ZWSP}`))).join("");
}

/** The text with no bare `#12` or `GH-12` that GitHub would link, outside code (which a host does not link in). */
export function withoutIssueLinks(text: string): string {
  return splitCode(text).map((piece) => (piece.code ? piece.text : plainNumbers(piece.text))).join("");
}

/**
 * `inertText` for text that moves from one host to another (decision 177): code is moved as it is, the rest is made inert exactly as
 * `inertText` does. `issueLinks: false` also keeps a bare `#12` or `GH-12` from linking to an issue of the new host (GitHub).
 */
export function inertTextKeepingCode(text: string, options: { issueLinks: boolean } = { issueLinks: true }): string {
  return splitCode(text).map((piece) => {
    if (piece.code) return piece.text;
    const inert = inertText(piece.text);
    return options.issueLinks ? inert : plainNumbers(inert);
  }).join("");
}
