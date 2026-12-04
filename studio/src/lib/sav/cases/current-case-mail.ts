import type { CaseEvent } from "./case-types";
import { unifiedCaseEntryOn } from "./smart-entry-switch";

type MailEvent = Pick<CaseEvent, "direction" | "sourceRef"> & Partial<Pick<CaseEvent, "occurredAt" | "mailCreatedAt" | "detail">>;

/** Customer time, then the original message's storage time and id. Journal writes never break ties. */
export function currentCaseMail<T extends MailEvent>(events: readonly T[], unified = unifiedCaseEntryOn()): T | undefined {
  let latest: T | undefined;
  for (const event of events) {
    if (event.direction !== "customer_inbound" || event.sourceRef?.type !== "email") continue;
    if (!latest || !unified || customerMailOrder(position(event), position(latest)) > 0) latest = event;
  }
  return latest;
}

function position(event: MailEvent): CustomerMailPosition {
  return {
    receivedAt: new Date(event.occurredAt ?? 0),
    createdAt: new Date(event.mailCreatedAt ?? 0),
    id: String(event.detail?.messageId ?? event.sourceRef.id),
  };
}

/** The explicit order of two customer mails: reception, then storage, then id, so a tie gives one answer whichever pass reads it. Positive: `a` is later. */
export type CustomerMailPosition = Readonly<{ receivedAt: Date; createdAt: Date; id: string }>;
export function customerMailOrder(a: CustomerMailPosition, b: CustomerMailPosition) {
  return a.receivedAt.getTime() - b.receivedAt.getTime() || a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
