// The form an item is written in: a new item from the overview, or an edit from its page. The state is set on the page's State menu, not here.

import { useEffect, useState } from "preact/hooks";
import type { ItemFields } from "./api.ts";
import { DescriptionChanged } from "./api.ts";
import { editedFields, shownText } from "./editFields.ts";

/** What a save gives besides the fields: only what the person changed, with the description they saw. */
type Edited = Partial<ItemFields> & { was?: string };

/** `also`: a second way to submit, beside the first (a new Item: "Create in To do" beside "Create", which files it in Backlog). */
export function ItemForm({ start, submitWords, onSubmit, onCancel, onDirty, also }: { start: ItemFields; submitWords: string; onSubmit: (fields: ItemFields, edited: Edited) => Promise<void>; onCancel: () => void; onDirty?: (dirty: boolean) => void; also?: { words: string; title?: string; onSubmit: (fields: ItemFields) => Promise<void> } }) {
  // `start` follows the Item while the form is open; the form keeps what it was opened with.
  const [opened] = useState(start);
  const [fields, setFields] = useState(opened);
  const [refused, setRefused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Whether anything differs from the start: a dialog around the form keeps the draft on a click outside.
  useEffect(() => onDirty?.((Object.keys(opened) as (keyof ItemFields)[]).some((key) => fields[key] !== opened[key])), [fields]);
  const set = (key: keyof ItemFields) => (event: Event) => setFields({ ...fields, [key]: (event.target as HTMLInputElement).value });
  const run = (send: (fields: ItemFields, edited: Edited) => Promise<void>) => (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    send(fields, editedFields(opened, fields, shownText(opened.body, start.body, refused))).then(
      () => setBusy(false),
      (problem: unknown) => {
        if (problem instanceof DescriptionChanged) setRefused(true);
        setError(problem instanceof Error ? problem.message : String(problem));
        setBusy(false);
      },
    );
  };
  const submit = run(onSubmit);
  return (
    <form class="item-form" onSubmit={submit}>
      <label>
        Title
        <input type="text" value={fields.title} onInput={set("title")} required disabled={busy} />
      </label>
      <label>
        Description (markdown)
        <textarea rows={8} value={fields.body} onInput={set("body")} disabled={busy} />
      </label>
      {refused && start.body !== opened.body && (
        <div class="version">
          <p class="muted num">Now (changed since you opened this form)</p>
          <pre class="version-text">{start.body.trim() || "(no description)"}</pre>
        </div>
      )}
      <label>
        Verification: how we know it is done
        <textarea rows={2} value={fields.verification} onInput={set("verification")} disabled={busy} />
      </label>
      <label>
        Labels, separated by commas
        <input type="text" value={fields.labels} onInput={set("labels")} disabled={busy} />
      </label>
      {start.parent !== undefined && (
        <label>
          Parent: the id of the item this one is under; empty for none
          <input type="text" value={fields.parent} onInput={set("parent")} disabled={busy} />
        </label>
      )}
      <label>
        Priority
        <select value={fields.priority} onChange={set("priority")} disabled={busy}>
          <option value="">major (default)</option>
          {["blocker", "critical", "minor"].map((priority) => (
            <option key={priority} value={priority}>{priority}</option>
          ))}
          {fields.priority === "major" && <option value="major">major</option>}
        </select>
      </label>
      <div class="form-actions">
        <button type="submit" class="primary" disabled={busy || fields.title.trim() === ""}>
          {busy ? "Saving…" : submitWords}
        </button>
        {also && (
          <button type="button" title={also.title} onClick={run(also.onSubmit)} disabled={busy || fields.title.trim() === ""}>
            {also.words}
          </button>
        )}
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
      {error && <p class="error">{error}</p>}
    </form>
  );
}
