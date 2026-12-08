// Text a restructuring moves from one Item to another (#438). The list does not say it in words: an edit of Item A leaves out a line of A's
// description, and an edit or a create of Item B has that line in its description. Pure.

import type { RestructureOp } from "../model/restructure.ts";

/** The lines of a text, trimmed, without the empty ones. */
export function textLines(text: string | undefined): string[] {
  return (text ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
}

/** The text an operation gives its Item's description, when it gives one. */
const described = (op: RestructureOp): string[] | undefined => (op.op === "edit" || op.op === "create") && op.description?.trim() ? textLines(op.description) : undefined;

/** A line of an Item's description that the list takes out of it and no operation puts anywhere. */
export interface LostText {
  /** The Item that gives it, by the name the operations use. */
  item: string;
  text: string;
}

/**
 * The lines the `proposed` list moves (taken out of one Item's description by an edit, and in the description of another operation), which the
 * `edited` list still takes out and no operation of it other than the giver's has. Nothing for a list that is the proposed one, for an edit of
 * the giver that is left out, and for a line a person copied into another operation by hand. `now` is an Item's description as it stands.
 */
export function lostText(proposed: readonly RestructureOp[], edited: readonly RestructureOp[], now: (item: string) => string | undefined): LostText[] {
  const gives = (list: readonly RestructureOp[], item: string): Set<string> => new Set(list.flatMap((op) => (op.item !== item ? described(op) ?? [] : [])));
  const lost: LostText[] = [];
  for (const op of proposed) {
    const kept = op.op === "edit" ? described(op) : undefined;
    if (!kept) continue;
    const goes = gives(proposed, op.item);
    const editedKept = edited.flatMap((each) => (each.op === "edit" && each.item === op.item ? [described(each)] : []))[0];
    const goesNow = gives(edited, op.item);
    for (const line of new Set(textLines(now(op.item)))) {
      if (!kept.includes(line) && goes.has(line) && editedKept && !editedKept.includes(line) && !goesNow.has(line) && !lost.some((each) => each.item === op.item && each.text === line)) lost.push({ item: op.item, text: line });
    }
  }
  return lost;
}
