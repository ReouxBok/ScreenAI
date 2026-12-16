// SAV-239 (Ugo 16/12): one interlocutor per customer. With `SAV_INTAKE_ONE_OPEN_TICKET=on` (zero mode only) the sorting agent links a customer's
// mail to the ticket of its Gmail thread (even one the team created outside the Studio) or to the customer's open ticket, instead of a second one.
// Pure: nothing here reads, writes or sends.
import type { IntakeHistory, IntakeMessage } from "./engine-types";

/** Clock gap tolerated between a Gmail message and the HubSpot email logged for it. */
export const SAV_INTAKE_THREAD_HISTORY_WINDOW_MS = 10 * 60_000;
const NOTE_SUMMARY_MAX = 500;

const lower = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
function loggedEmail(text: string): { from: string; to: string[] } | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object") return null;
    const { from, to } = parsed as { from?: unknown; to?: unknown };
    return { from: lower(from), to: lower(to).split(/[;,\s]+/).filter(Boolean) };
  } catch {
    return null;
  }
}

/** The tickets whose HubSpot history holds an email that is a message of this Gmail thread: same customer address (sender of an inbound
 * message, recipient of an outbound one) and same time within ten minutes. A data match on what is already read, never a reading of intent. */
export function savIntakeThreadTicketsFromHistory(customer: string, thread: readonly Pick<IntakeMessage, "fromEmail" | "toEmails" | "direction" | "receivedAt">[],
  histories: readonly { ticketId: string; history: IntakeHistory }[]) {
  const address = lower(customer);
  if (!address) return [];
  const sides = thread.flatMap(message => {
    const at = Date.parse(message.receivedAt);
    const customerSide = message.direction === "inbound" ? lower(message.fromEmail) === address : message.toEmails.some(to => lower(to) === address);
    return customerSide && Number.isFinite(at) ? [{ at, inbound: message.direction === "inbound" }] : [];
  });
  return histories.filter(({ history }) => history.some(event => {
    if (event.kind !== "email") return false;
    const email = loggedEmail(event.text);
    const at = Date.parse(event.at);
    return Boolean(email) && sides.some(side => Math.abs(side.at - at) <= SAV_INTAKE_THREAD_HISTORY_WINDOW_MS
      && (side.inbound ? email!.from === address : email!.to.includes(address)));
  })).map(({ ticketId }) => ticketId).sort();
}

/** « Le client parle aussi de : … » (or the given lead): the model's title and summary of the whole mail (every request), else the start of the mail. */
export function savIntakeAlsoAboutNote(summary: { title?: string; description?: string } | undefined, fallback: string, lead = "Le client parle aussi de") {
  const text = [summary?.title, summary?.description].map(part => part?.trim()).filter(Boolean).join(" — ") || fallback.trim() || "message sans texte";
  return `${lead} : ${text.length > NOTE_SUMMARY_MAX ? `${text.slice(0, NOTE_SUMMARY_MAX - 1)}…` : text}`;
}

export const savIntakeMultiOpenNote = (ticketIds: readonly string[]) => `Client avec plusieurs tickets ouverts : ${ticketIds.map(id => `#${id}`).join(", ")}.`;
