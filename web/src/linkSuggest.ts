// The other Item's field of the Item page's link form suggests Items as a person types (owner's feedback): by id and by the words
// of the title. Pure.

/** What a suggestion needs of an Item: the Items list's row. */
export interface Suggestible {
  key: string;
  /** "L-4", "#342". */
  label: string;
  title: string;
}

/** The Item's id as a link takes it: the key's part after `<host>:work:`. */
export const idOfKey = (key: string): string => key.split(":").slice(2).join(":");

/**
 * The Items that match `query`, best first, at most `limit`, never `self`: every word of the query is in the id or the title,
 * case-insensitive ("4", "L-4", "#342", "length table"). An exact id comes first, in the order of `rows` otherwise.
 */
export function linkSuggestions<T extends Suggestible>(rows: readonly T[], query: string, self: string, limit = 8): T[] {
  const tokens = query.toLowerCase().split(/\s+/).filter((token) => token !== "");
  if (tokens.length === 0) return [];
  // An exact id: "L-4", "#342", or the number alone ("4" for L-4).
  const exact = (row: T): boolean => {
    if (tokens.length !== 1) return false;
    const token = tokens[0]!.replace(/^#/, "");
    const id = idOfKey(row.key).toLowerCase();
    return token === id || token === row.label.toLowerCase().replace(/^#/, "") || token === /(\d+)$/.exec(id)?.[1];
  };
  const hits = rows.filter((row) => row.key !== self && tokens.every((token) => row.label.toLowerCase().includes(token) || idOfKey(row.key).toLowerCase().includes(token.replace(/^#/, "")) || row.title.toLowerCase().includes(token)));
  return [...hits.filter(exact), ...hits.filter((row) => !exact(row))].slice(0, limit);
}
