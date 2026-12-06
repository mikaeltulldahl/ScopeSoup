// Text from people or agents made safe inside a prompt's markers (and in command output a session reads). Pure.

const MARKER_TAG = /<(?=\s*\/?\s*(?:item|earlier)(?![\w-]))/gi;

/**
 * An opening or closing `item` or `earlier` tag in the text has its `<` written as `&lt;`, so it cannot end the block it is in and
 * pass what follows off as the prompt's own words.
 */
export function inertTags(text: string): string {
  return text.replace(MARKER_TAG, "&lt;");
}
