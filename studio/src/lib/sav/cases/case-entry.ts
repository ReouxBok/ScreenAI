import type { startV2FromThreadlessTicket, ThreadlessEntryResult } from "./threadless-entry";
import type { CustomerReturnDeps, CustomerReturnOutcome } from "./customer-return-store";
import type { CaseRelayResult } from "./intake-boundary";

/** Subset of readIntakeExecutionProgress: `confirmed` already requires every required
 * intake effect to be confirmed, not merely a plan or a succeeded run. */
export type IntakeProgress = { state: string; ticketId: string | null; confirmed: boolean; effects?: unknown[] } | null;

type RelayEntry = { kind: "relay"; messageId: string; progress: IntakeProgress; ownerTicket?: string; ports: RelayPorts };
type RelayPorts = {
  routeReturn?: (messageId: string) => Promise<CaseRelayResult | null>;
  confirmed: (receipt: NonNullable<IntakeProgress>) => Promise<CaseRelayResult>;
  acknowledge: () => Promise<CaseRelayResult>;
};

/** Choose the proof before opening a case. Each writer rechecks its proof under the ticket lock. */
type ReturnEntry = { kind: "customer_return"; messageId: string; deps: CustomerReturnDeps };
type OwnerTicketEntry = { kind: "owner_ticket"; input: Parameters<typeof startV2FromThreadlessTicket>[0] };
type OwnerMailEntry = {
  kind: "owner_mail";
  confirmed: () => Promise<CaseRelayResult>;
  manual: () => Promise<CaseRelayResult | string>;
};
export function enterCase(entry: OwnerTicketEntry): Promise<ThreadlessEntryResult>;
export function enterCase(entry: OwnerMailEntry): Promise<CaseRelayResult | string>;
export function enterCase(entry: ReturnEntry): Promise<CustomerReturnOutcome>;
export function enterCase(entry: RelayEntry): Promise<CaseRelayResult>;
export async function enterCase(entry: ReturnEntry | RelayEntry | OwnerTicketEntry | OwnerMailEntry): Promise<CustomerReturnOutcome | CaseRelayResult | ThreadlessEntryResult | string> {
  if (entry.kind === "owner_ticket") {
    const { startV2FromThreadlessTicket } = await import("./threadless-entry");
    return startV2FromThreadlessTicket(entry.input);
  }
  if (entry.kind === "owner_mail") {
    const relay = await entry.confirmed();
    return "skipped" in relay && relay.skipped === "owner_handover_no_v1_execution" ? entry.manual() : relay;
  }
  if (entry.kind === "customer_return") {
    const { routeCustomerReturn } = await import("./customer-return-store");
    return routeCustomerReturn(entry.messageId, entry.deps);
  }
  const { messageId, progress, ownerTicket, ports } = entry;
  if (ownerTicket !== undefined) {
    if (progress?.ticketId === ownerTicket) return ports.confirmed(progress);
    if (progress?.ticketId) return { skipped: "owner_handover_ticket_mismatch" };
    return { skipped: progress ? "intake_not_confirmed" : "owner_handover_no_v1_execution" };
  }
  const engaged = progress && (progress.ticketId || progress.effects === undefined || progress.effects.length > 0);
  if (!engaged || (progress.confirmed && progress.state === "confirmed" && progress.ticketId)) {
    const routed = await ports.routeReturn?.(messageId);
    if (routed) return routed;
  }
  return engaged ? ports.confirmed(progress) : ports.acknowledge();
}
