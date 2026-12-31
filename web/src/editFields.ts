// What an edit of an Item's text sends (#696): only what the person changed, and the description they saw, so the server can refuse to
// write it over a newer one.

/**
 * The fields that differ from `opened`, the form's fields when it was opened; the description when it differs from `was`, the one the page
 * shows (after a refusal the newest, so a person can also decide for the one they opened).
 */
export function editedFields<T extends { body: string }>(opened: T, fields: T, was: string): Partial<T> & { was?: string } {
  const changed: Partial<T> = {};
  for (const key of Object.keys(fields) as (keyof T)[]) if (fields[key] !== (key === "body" ? was : opened[key])) changed[key] = fields[key];
  return { ...changed, ...(changed.body !== undefined ? { was } : {}) };
}

/**
 * The description a person's text is compared with: the one shown when they began, and after a refusal the newest, which the page shows
 * beside their text from then on.
 */
export const shownText = (opened: string, newest: string, refused: boolean): string => (refused ? newest : opened);
