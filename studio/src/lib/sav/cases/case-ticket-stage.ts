// V2 ticket states (local, OFF): the PURE part that turns A's rules (`customer-return.ts`: plan, gate, verification) into an effect of the EXISTING executor.
//   « waiting for the customer »  after a CONFIRMED V2 reply        key `case-stage:<case>:waiting_customer:<reply key>`
//   « closed »                    after a PROVEN resolution          key `case-stage:<case>:closed:cycle-<n>`
//   « handoff »                   after the V2 hand-over (SAV-92)    key `case-stage:<case>:handoff:handoff-v<n>`
// Nothing here reads, writes or sends. The write is the ticket's pipeline stage and nothing else (never a property of the customer's data); the owner is never set, and
// only the hand-over clears it (Ugo 17/11: « Nouveau », no owner, so the team picks the ticket up).
import type { EffectIntent } from "../intake/execution-types";
import { SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import type { CaseTicketStageIntent, CaseTicketStageTarget, CaseTicketStageTrigger } from "./customer-return";

export const TICKET_STAGE_KEY_PREFIX = "case-stage:";
export const TICKET_STAGE_CONTRACT = "sav-v2-ticket-stage.v1";
export const TICKET_STAGE_GENERATION = 9;
/** SAV-190 r9 (review Astra r8): the reason a hand-back stage `main` queued is cancelled before any HubSpot call; the ticket is then evaluated again. */
export const TICKET_STAGE_LEGACY_CANCELLED = "SAV_TICKET_STAGE_CANCELLED_LEGACY_REEVALUATED";

/** What an execution of this kind seals: the plan A's rule produced and what triggered it. The owner id is NOT in it (it is read from the injected configuration when acting). */
export type TicketStagePayload = Readonly<{
  contract: typeof TICKET_STAGE_CONTRACT;
  intent: CaseTicketStageIntent;
  trigger: CaseTicketStageTrigger;
  /** SAV-92 (16/11): « closed » only, the families of the requests the proof resolved, sealed by the closure for its note. Absent (older row): the generic label. */
  closureFamilies?: readonly string[];
  smartClosure?: { caseVersion: number };
  smartHandoffNote?: string;
  /** SAV-190 r6 (Ugo 04/12): the hand-back of an assignment the agent did not take (a person's assignment to Setup): « Nouveau » and its note, never the priority. */
  ownerHandBack?: true;
  /** SAV-190 r9: queued by this code (`TICKET_STAGE_GENERATION`); absent, `main` queued it: a hand-back of an assignment from `main` is never run as queued. */
  generation?: number;
}>;

const fault = (code: string): never => { throw new Error(`SAV_TICKET_STAGE_${code}`); };
const TICKET = /^[0-9]{1,30}$/;
const OWNER = /^[0-9]{1,20}$/;

/**
 * The executor intent: the stage to reach and the V2 owner to keep. `expectedOwnerId` is the ticket's owner the verification must still find (the pole A rule: only the V2
 * owner's ticket is moved, and a person who took it in the meantime makes the write « not applied », never confirmed).
 */
export function buildTicketStageIntent(plan: CaseTicketStageIntent, v2OwnerId: string, ownerHandBack = false): EffectIntent {
  if (!TICKET.test(plan.ticketId) || !OWNER.test(v2OwnerId) || !plan.key.startsWith(TICKET_STAGE_KEY_PREFIX) || !/^[A-Za-z0-9_-]{1,40}$/.test(plan.stageId)) return fault("INTENT_INVALID");
  return {
    kind: "ticket_stage", permission: SAV_CASE_EFFECT_PERMISSIONS.stage, key: plan.key, ticketId: plan.ticketId, sourceMessageId: plan.caseId,
    properties: plan.target === "handoff" ? { hs_pipeline_stage: plan.stageId, hubspot_owner_id: "" } : { hs_pipeline_stage: plan.stageId }, expectedOwnerId: v2OwnerId,
    ...(plan.target === "handoff" && ownerHandBack ? { keepPriority: true } : {}),
  };
}

export const ticketStageTarget = (intent: Pick<EffectIntent, "key">): CaseTicketStageTarget | null =>
  /^case-stage:[^:]+:waiting_customer:/.test(intent.key) ? "waiting_customer" : /^case-stage:[^:]+:closed:/.test(intent.key) ? "closed"
    : /^case-stage:[^:]+:handoff:/.test(intent.key) ? "handoff" : /^case-stage:[^:]+:customer_reply:/.test(intent.key) ? "customer_reply" : null;
