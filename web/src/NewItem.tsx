// The "New item" button in the top bar and the dialog it opens; on every page, as the board's person.
import { useEffect, useState } from "preact/hooks";
import { itemHref } from "./route.ts";
import { postItem } from "./api.ts";
import type { ItemFields } from "./api.ts";
import { Dialog } from "./Dialog.tsx";
import { ItemForm } from "./ItemForm.tsx";
import { useTheme } from "./useTheme.ts";

/** The event that opens the dialog with the parent filled in: an Item page's "New child item" (#365). */
export const NEW_CHILD = "scopesoup:new-child";

/** Opens the New item dialog with `parent` (an Item id) as the parent. */
export const newChild = (parent: string): void => void window.dispatchEvent(new CustomEvent(NEW_CHILD, { detail: parent }));

export function NewItem() {
  const theme = useTheme();
  // Null while closed; else the parent the draft starts with (empty for none).
  const [writing, setWriting] = useState<string | null>(null);
  useEffect(() => {
    const open = (event: Event) => setWriting(String((event as CustomEvent).detail ?? ""));
    window.addEventListener(NEW_CHILD, open);
    return () => window.removeEventListener(NEW_CHILD, open);
  }, []);
  // The draft in the dialog has text in it: a click outside then keeps the dialog.
  const [dirty, setDirty] = useState(false);
  const close = () => {
    setWriting(null);
    setDirty(false);
  };
  // In Backlog, or straight to To do when the person means it now (decision 120).
  const create = (fields: ItemFields, todo: boolean) =>
    postItem(fields, todo).then(({ ref }) => {
      close();
      location.hash = itemHref(ref);
    });
  return (
    <>
      <button type="button" class="primary new-item" onClick={() => setWriting("")}>
        New {theme.words.itemOne}
      </button>
      {writing !== null && (
        <Dialog label={`New ${theme.words.itemOne}`} onClose={close} focusSelector="input" keepOnOutsideClick={dirty}>
          <h3 class="dialog-title">New {theme.words.itemOne}</h3>
          <ItemForm
            start={{ title: "", body: "", verification: "", labels: "", parent: writing, priority: "" }}
            submitWords="Create"
            onDirty={setDirty}
            onSubmit={(fields) => create(fields, false)}
            also={{ words: "Create in To do", title: "Agents may start it at once; Create puts it in Backlog, where nothing starts", onSubmit: (fields) => create(fields, true) }}
            onCancel={close}
          />
        </Dialog>
      )}
    </>
  );
}
