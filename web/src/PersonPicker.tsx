// Who is at the board, picked at the top. The people Scope Soup knows (holds, log lines, answers) are offered, and a new
// name can be typed. The pick stays in this browser (src/person.ts); every answer, claim and release records it.

import { useState } from "preact/hooks";
import { usePerson } from "./api.ts";
import { cleanName, PERSON_MAX, pickerOptions, setPerson } from "./person.ts";

/** Not a name: a cleaned name never starts with a space. */
export const NEW = " new";

/** The name field a "Someone new…" pick opens: a cleaned name is handed to `onAdd`. Never autofilled by the browser. */
export function NamePrompt({ label, id, placeholder = "your name", onAdd, onCancel, disabled }: { label: string; id: string; placeholder?: string; onAdd: (name: string) => void; onCancel: () => void; disabled?: boolean }) {
  const [typed, setTyped] = useState("");
  const name = cleanName(typed);
  return (
    <form
      class="person-picker"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name) return;
        setTyped("");
        onAdd(name);
      }}
    >
      <label for={id}>{label}</label>
      <input id={id} type="text" autocomplete="off" maxLength={PERSON_MAX} placeholder={placeholder} value={typed} disabled={disabled} onInput={(event) => setTyped(event.currentTarget.value)} />
      <button type="submit" disabled={disabled || !name}>Add</button>
      <button type="button" disabled={disabled} onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

export function PersonPicker({ known, names }: { known: readonly string[]; names?: Readonly<Record<string, string>> }) {
  const person = usePerson();
  const options = pickerOptions(known, person, names);
  const [adding, setAdding] = useState(false);

  // Always a dropdown of the people known and "Someone new…", also when none is known yet; the name field only for a new one.
  if (adding) {
    return (
      <NamePrompt
        label="You are"
        id="person-name"
        onAdd={(name) => {
          setPerson(name);
          setAdding(false);
        }}
        onCancel={() => setAdding(false)}
      />
    );
  }
  return (
    <div class="person-picker">
      <label for="person-select">You are</label>
      <select
        id="person-select"
        value={person}
        onChange={(event) => {
          const value = event.currentTarget.value;
          if (value === NEW) {
            event.currentTarget.value = person;
            setAdding(true);
          } else setPerson(value);
        }}
      >
        {!person && <option value="">pick who you are</option>}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
        <option value={NEW}>Someone new…</option>
      </select>
    </div>
  );
}
