// What the page sends for an edit of an Item's text (web/src/editFields.ts, #696). All names are synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { editedFields, shownText } from "../web/src/editFields.ts";

const opened = { title: "Show the tides", body: "Heights and times.", verification: "", labels: "tides", priority: "" };

test("a new title sends the title alone: a description changed elsewhere meanwhile is not written back", () => {
  assert.deepEqual(editedFields(opened, { ...opened, title: "Show all tides" }, opened.body), { title: "Show all tides" });
  assert.deepEqual(editedFields(opened, { ...opened }, opened.body), {});
});

test("after a refusal, the description the form was opened with is sent when the person decides for it", () => {
  assert.deepEqual(editedFields(opened, { ...opened }, "Heights and times, in metres."), { body: opened.body, was: "Heights and times, in metres." });
  assert.deepEqual(editedFields(opened, { ...opened, body: "Heights and times, in metres." }, "Heights and times, in metres."), {}, "the newest is there already");
});

test("a new description names the one the page showed: the one it was opened with, and after a refusal the newest", () => {
  const mine = { ...opened, body: "Heights, times and wind." };
  const newest = "Heights and times, in metres.";
  assert.deepEqual(editedFields(opened, mine, shownText(opened.body, newest, false)), { body: mine.body, was: opened.body });
  assert.deepEqual(editedFields(opened, mine, shownText(opened.body, newest, true)), { body: mine.body, was: newest });
});
