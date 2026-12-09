// `GET /api/activity`: reads the Items, sessions, batches and the store's events the timeline needs, and the settings'
// log, then builds the rows with core (src/core/activity.ts).

import { ACTIVITY_EVENTS, buildActivity, type SettingsSave } from "../core/activity.ts";
import type { ActivityView } from "../core/views.ts";
import type { Batch, Change, Session, WorkItem } from "../model/types.ts";
import type { Store } from "../store/store.ts";
import type { Histories } from "../orchestrator/pacing.ts";
import { sessionUses } from "./usage.ts";

/** The store's events read at most: the newest of the kinds the timeline shows. */
const MAX_EVENTS = 5000;
/** How far back the sessions' use is worked out from the readings. */
const USES_MS = 7 * 24 * 3600_000;

export function activityView(store: Store, settings: SettingsSave[], now: Date, histories: Histories = []): ActivityView {
  const sessions = store.list<Session>("session");
  return buildActivity(
    {
      works: store.list<WorkItem>("work"),
      changes: store.list<Change>("change"),
      sessions,
      batches: store.list<Batch>("batch"),
      events: store.eventsOfKinds(ACTIVITY_EVENTS, MAX_EVENTS),
      settings,
      // What the last week's sessions used where they bill no dollars (decision 209); older rows keep only their dollars.
      uses: sessionUses(store, sessions.filter((session) => Date.parse(session.startedAt) >= now.getTime() - USES_MS), now, histories),
    },
    now.toISOString(),
  );
}
