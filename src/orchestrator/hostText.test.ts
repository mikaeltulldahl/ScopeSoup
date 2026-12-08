import assert from "node:assert/strict";
import { test } from "node:test";
import { inertFile, inertText, inertTextKeepingCode, splitCode, withoutIssueLinks } from "./hostText.ts";

const Z = "\u200b";

test("every closing keyword is broken, in any case", () => {
  for (const word of ["close", "closes", "closed", "fix", "fixes", "fixed", "resolve", "resolves", "resolved", "CLOSES", "Fixes", "rEsOlVeD"]) {
    const out = inertText(`${word} #3`);
    assert.equal(out, `${word[0]}${Z}${word.slice(1)} #3`);
    assert.doesNotMatch(out, /\b(close[sd]?|fix(e[sd])?|resolve[sd]?)\s+#/i);
  }
});

test("keywords before every reference form are broken", () => {
  const out = inertText("closes owner/other#9, resolves https://github.com/o/r/issues/9, Fixes: #3");
  assert.doesNotMatch(out, /\b(closes|resolves|fixes)\b/i);
  assert.equal(out.replaceAll(Z, ""), "closes owner/other#9, resolves https://github.com/o/r/issues/9, Fixes: #3");
});

test("words that only contain a keyword are left alone", () => {
  assert.equal(inertText("prefix fixture closet disclose unresolved"), "prefix fixture closet disclose unresolved");
});

test("mentions are broken, also in an email-like text", () => {
  assert.equal(inertText("thanks @someone"), `thanks @${Z}someone`);
  assert.equal(inertText("a@b.se"), `a@${Z}b.se`);
  assert.equal(inertText("@9lives and @ alone"), `@${Z}9lives and @ alone`);
});

test("text without keywords or mentions is returned unchanged", () => {
  const text = "Caches per harbour.\n\n- one `thing` (see #4)";
  assert.equal(inertText(text), text);
});

test("a file name loses its backticks and its mentions", () => {
  assert.equal(inertFile("src/`x`.ts"), "src/x.ts");
  assert.equal(inertFile("@scope/pkg"), `@${Z}scope/pkg`);
});

test("no image reaches a host: an attached one is named, any other becomes its alt text and address in words", () => {
  const out = inertText([
    "Attached: ![the header, before](media/head-before.png) ![](media/x.svg)",
    "Inline: ![a cat](https://example.com/cat.png) and ![titled](<https://example.com/t.png> \"Title\")",
    "Reference: ![logo][brand] and ![collapsed][] and a shortcut ![brand]",
    "HTML: <img src=\"https://tracker.example/pixel.gif\" alt=\"pixel\"> <IMG SRC=x>",
    "",
    "[brand]: https://example.com/logo.png",
  ].join("\n"));
  assert.match(out, /\(the header, before: image on the board\) \(image on the board\)/);
  assert.match(out, /a cat \(image: https:\/\/example\.com\/cat\.png\)/);
  assert.match(out, /titled \(image: https:\/\/example\.com\/t\.png\)/);
  assert.match(out, /logo \(image: brand\) and collapsed \(image: collapsed\)/);
  assert.match(out, /pixel \(image: https:\/\/tracker\.example\/pixel\.gif\) \(image: x\)/);
  // Nothing a host would draw as a picture is left.
  assert.doesNotMatch(out, /!\[|<img|media\//i);
});

test("code is kept as it is, the text around it is made inert", () => {
  const text = "ping @bob and `@name closes #3` then\n\n```ts\nconst a = \"@x\"; // fixes #1\n```\n\nmore @carol";
  assert.equal(inertTextKeepingCode(text), `ping @${Z}bob and \`@name closes #3\` then\n\n\`\`\`ts\nconst a = "@x"; // fixes #1\n\`\`\`\n\nmore @${Z}carol`);
  assert.equal(inertTextKeepingCode(text, { issueLinks: false }).includes("`@name closes #3`"), true);
});

test("a malformed or unclosed code span or fence is not code: no mention gets through", () => {
  const cases = [
    "`unclosed @bob",
    "``two`one @bob ``` @bob",
    "``` \n@bob\nno closing fence",
    "~~~\n@bob\n```\n@carol",
    "`a | @bob`",
    "<a title=\"`\">@bob `",
    "\\`@bob\\`",
    "line one `starts\n@bob ends` here",
    "> ```\n> @bob\n> ```",
    "- item\n\n    ```\n    @bob\n    ```",
    "<div>\n```\n@bob\n```\n</div>",
    "<pre>\n\n```\n@bob\n```",
    "```a`b\n@bob\n```",
  ];
  for (const text of cases) assert.doesNotMatch(inertTextKeepingCode(text), /@(?=[a-z])/, text);
});

test("a fence closes only with the same kind of fence, at least as long", () => {
  const out = inertTextKeepingCode("````\n```\n@bob\n```\n````\n@carol");
  assert.match(out, /````\n```\n@bob\n```\n````\n@​carol/);
  assert.match(inertTextKeepingCode("~~~\n```\n@bob\n~~~\n@carol"), /@bob\n~~~\n@​carol/);
});

test("the pieces put together are the text", () => {
  for (const text of ["", "a", "`a` b `c", "```\nx", "x\r\n```\r\ny\r\n```\r\nz", "``a`b`` `"]) assert.equal(splitCode(text).map((piece) => piece.text).join(""), text);
});

test("a bare #12 and GH-12 link to nothing, outside code, and read the same", () => {
  const out = withoutIssueLinks("see #12, (#7) and GH-3; `#4`; owner/name#5; &#39; [a](#top) https://x.example/p#9\n```\n#8\n```");
  assert.equal(out.replaceAll(Z, ""), "see #12, (#7) and GH-3; `#4`; owner/name#5; &#39; [a](#top) https://x.example/p#9\n```\n#8\n```");
  assert.equal(out, `see #${Z}12, (#${Z}7) and GH-${Z}3; \`#4\`; owner/name#5; &#39; [a](#top) https://x.example/p#9
\`\`\`
#8
\`\`\``);
});

test("a mention that a host would not read as code is made inert, though backticks are around it", () => {
  for (const text of [
    "a ` left open\nand ` @name ` after it",
    "<div>\n`@name`\n</div>",
    "<pre>\n\n`@name`\n\n</pre>",
    "- a list\n  ```\n@name is out of the list\n  ```",
  ]) assert.ok(!inertTextKeepingCode(text).includes("@name"), text);
  // A new paragraph starts over.
  assert.equal(inertTextKeepingCode("a ` left open\n\nand `@name` is code"), "a ` left open\n\nand `@name` is code");
});
