// What an edit of an Item's text sends (#696): only what the person changed, and the description they saw, so the server can refuse to
// write it over a newer one.

/** The fields that differ from `opened`, the form's fields when it was opened. A new description goes with `was`, the one the page showed. */
export function editedFields<T extends { body: string }>(opened: T, fields: T, was: string): Partial<T> & { was?: string } {
  const changed: Partial<T> = {};
  for (const key of Object.keys(fields) as (keyof T)[]) if (fields[key] !== opened[key]) changed[key] = fields[key];
  return { ...changed, ...(fields.body !== opened.body ? { was } : {}) };
}

/**
 * The description a person's text is compared with: the one shown when they began, and after a refusal the newest, which the page shows
 * beside their text from then on.
 */
export const shownText = (opened: string, newest: string, refused: boolean): string => (refused ? newest : opened);
