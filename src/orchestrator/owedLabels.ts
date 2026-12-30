// Items whose needs-decision label may still be on the host though nothing there waits for an answer (#588): an answer landed, and a
// request after it failed. Kept on this machine only, until a tick settles the label.

import type { Ref } from "../model/types.ts";
import { refKey } from "../model/types.ts";
import type { Store } from "../store/store.ts";
import type { Context } from "./context.ts";
import { errorText } from "./context.ts";

const OWED_LABELS_KEY = "orchestrator.owed_labels";
const RETRY_MS = 5 * 60_000;
/** Then it is given up: the issue is gone, or the token may not change labels. */
const GIVE_UP_MS = 24 * 3600_000;

export interface OwedLabel {
  item: Ref;
  /** When it was first tried again by a tick, and when last. */
  since?: string;
  tried?: string;
}

export function readOwedLabels(store: Store): OwedLabel[] {
  return JSON.parse(store.getValue(OWED_LABELS_KEY) ?? "[]") as OwedLabel[];
}

const write = (store: Store, owed: readonly OwedLabel[]): void => store.setValue(OWED_LABELS_KEY, JSON.stringify(owed));
const others = (store: Store, item: Ref): OwedLabel[] => readOwedLabels(store).filter((each) => refKey(each.item) !== refKey(item));

/** Notes the Item. The caller writes the event in the same transaction. */
export function oweLabel(store: Store, item: Ref): void {
  write(store, [...others(store, item), { item }]);
}

/** Settles one Item's label a tick, each at once and then every 5 minutes for a day. The host is read first: a label still needed stays. */
export async function retryOwedLabels(ctx: Context): Promise<void> {
  const { store, actions } = ctx.deps;
  const settle = actions.settleQuestions;
  const now = Date.parse(ctx.at);
  const due = settle && readOwedLabels(store).find((each) => each.tried === undefined || Math.abs(now - Date.parse(each.tried)) >= RETRY_MS);
  if (!settle || !due) return;
  const key = refKey(due.item);
  const since = due.since ?? ctx.at;
  const done = (kind: string, reason: string): void => store.tx(() => {
    write(store, others(store, due.item));
    ctx.forget("orchestrator.label_wait", key);
    ctx.commit(kind, reason, key);
  });
  try {
    await settle(due.item);
    done("orchestrator.label_settled", `The needs-decision label of ${due.item.id} on ${due.item.host}, left when an answer was written, is settled.`);
  } catch (error) {
    if (now - Date.parse(since) >= GIVE_UP_MS) return done("orchestrator.host_write_failed", `The needs-decision label of ${due.item.id} on ${due.item.host} could not be removed for a day, and is left to a person: ${errorText(error)}`);
    store.tx(() => {
      write(store, [...others(store, due.item), { item: due.item, since, tried: ctx.at }]);
      ctx.say("orchestrator.label_wait", `The needs-decision label of ${due.item.id} on ${due.item.host} could not be removed yet, and is tried again every 5 minutes: ${errorText(error)}`, key);
    });
  }
}
