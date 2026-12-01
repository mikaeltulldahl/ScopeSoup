// An Item draft in Your turn (decision 95): a new Item an agent proposed, waiting for a person's Approve or Deny. Approve makes the
// real Item on the source Item's host (Edit first changes its text); Deny drops it. Its text came from an agent: data.
// The card shows two lines of it; a click on the card (or its title) opens it whole, with the Item it came from.

import { useState } from "preact/hooks";
import type { DraftView } from "./api.ts";
import { postItemDraft, useNow } from "./api.ts";
import { Dialog } from "./Dialog.tsx";
import { ago } from "./format.ts";
import { Markdown } from "./Markdown.tsx";
import { itemHref } from "./route.ts";

const ROLE_WORDS: Record<DraftView["role"], string> = { triage: "the triage", implementor: "the implementor", reviewer: "the reviewer" };

/** The description as one line of plain text, for the card's two-line preview; Edit shows it whole. */
const plain = (markdown: string): string => markdown.replace(/^\s*(#+|>|[-+*]|\d+\.)\s+/gm, "").replace(/[`*_|]/g, "").replace(/\s+/g, " ").trim();

export function DraftCard({ draft }: { draft: DraftView }) {
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [editing, setEditing] = useState(false);
  const [reading, setReading] = useState(false);
  const [text, setText] = useState({ title: draft.title, description: draft.description, verification: draft.verification });
  const act = (action: "approve" | "deny", edited?: typeof text) => {
    setBusy(true);
    setProblem("");
    postItemDraft(draft.id, action, edited ?? {})
      .then(() => setEditing(false))
      .catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)))
      .finally(() => setBusy(false));
  };
  const field = (key: keyof typeof text) => (event: Event) => setText({ ...text, [key]: (event.target as HTMLInputElement).value });
  const source = (
    <>
      From {ROLE_WORDS[draft.role]}, on <a href={itemHref(draft.from.key)}>{/^\d+$/.test(draft.from.id) ? `#${draft.from.id}` : draft.from.id}</a>
      {draft.from.title ? ` (${draft.from.title})` : ""}
    </>
  );
  const preview = plain(draft.description) || (draft.verification ? `Verification: ${draft.verification}` : "");
  return (
    <>
      <div
        class="card tone-yours draft-card"
        // A click anywhere on the card but its link and buttons opens the whole draft, as other cards open their Item; not
        // the end of selecting some of its text.
        onClick={(event) => {
          if ((event.target as HTMLElement).closest("a, button")) return;
          if (window.getSelection()?.toString()) return;
          setReading(true);
        }}
      >
        <div class="card-head">
          <button type="button" class="card-title draft-open" onClick={() => setReading(true)}>{draft.title}</button>
        </div>
        <p class="reason">{source}</p>
        {preview && <p class="draft-preview">{preview}</p>}
        <div class="tags draft-actions">
          <span class="tag tag-draft">draft</span>
          {!draft.readOnly && (
            <>
              <button type="button" class="primary" disabled={busy} onClick={() => act("approve")}>Approve</button>
              <button type="button" disabled={busy} onClick={() => setEditing(true)}>Edit</button>
            </>
          )}
          <button type="button" disabled={busy} onClick={() => act("deny")}>Deny</button>
          <span class="when num">{ago(draft.at, now)}</span>
        </div>
        {draft.readOnly && <p class="reason draft-readonly">{draft.readOnly}</p>}
        {problem && <p class="error" role="alert">{problem}</p>}
      </div>
      {/* The dialogs are beside the card, not in it, so a click on their backdrop never lands on the card. */}
      {reading && (
        <Dialog label={`Draft: ${draft.title}`} onClose={() => setReading(false)}>
          <h3 class="dialog-title">{draft.title}</h3>
          <p class="muted draft-source">{source}</p>
          {draft.description ? <Markdown text={draft.description} /> : <p class="empty">No description.</p>}
          {draft.verification && (
            <>
              <h4>Verification</h4>
              <Markdown text={draft.verification} />
            </>
          )}
          <div class="form-actions">
            <button type="button" onClick={() => setReading(false)}>Close</button>
          </div>
        </Dialog>
      )}
      {editing && (
        <Dialog label="Edit the draft" onClose={() => setEditing(false)} focusSelector="input" keepOnOutsideClick>
          <h3 class="dialog-title">Edit the draft, then approve</h3>
          <p class="muted draft-source">{source}</p>
          <form class="item-form" onSubmit={(event) => { event.preventDefault(); act("approve", text); }}>
            <label>
              Title
              <input type="text" value={text.title} onInput={field("title")} required disabled={busy} />
            </label>
            <label>
              Description (markdown)
              <textarea rows={8} value={text.description} onInput={field("description")} disabled={busy} />
            </label>
            <label>
              Verification: how we know it is done
              <textarea rows={2} value={text.verification} onInput={field("verification")} disabled={busy} />
            </label>
            <div class="form-actions">
              <button type="submit" class="primary" disabled={busy || text.title.trim() === ""}>{busy ? "Approving…" : "Approve"}</button>
              <button type="button" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
            </div>
            {problem && <p class="error">{problem}</p>}
          </form>
        </Dialog>
      )}
    </>
  );
}
