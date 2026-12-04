// V2 ticket states (local, OFF): the PURE part that turns A's rules (`customer-return.ts`: plan, gate, verification) into an effect of the EXISTING executor.
//   « waiting for the customer »  after a CONFIRMED V2 reply        key `case-stage:<case>:waiting_customer:<reply key>`
//   « closed »                    after a PROVEN resolution          key `case-stage:<case>:closed:cycle-<n>`
//   « handoff »                   after the V2 hand-over (SAV-92)    key `case-stage:<case>:handoff:handoff-v<n>`
// Nothing here reads, writes or sends. The write is the ticket's pipeline stage and nothing else (never a property of the customer's data); the owner is never set, and
// only the hand-over clears it (Ugo 17/11: « Nouveau », no owner, so the team picks the ticket up), except the hand-back of a person's assignment (Ugo 04/12: owner untouched).
import type { EffectIntent } from "../intake/execution-types";
import { SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import type { CaseTicketStageIntent, CaseTicketStageTarget, CaseTicketStageTrigger } from "./customer-return";

export const TICKET_STAGE_KEY_PREFIX = "case-stage:";
export const TICKET_STAGE_CONTRACT = "sav-v2-ticket-stage.v1";

/** What an execution of this kind seals: the plan A's rule produced and what triggered it. The owner id is NOT in it (it is read from the injected configuration when acting). */
export type TicketStagePayload = Readonly<{
  contract: typeof TICKET_STAGE_CONTRACT;
  intent: CaseTicketStageIntent;
  trigger: CaseTicketStageTrigger;
  /** SAV-92 (16/11): « closed » only, the families of the requests the proof resolved, sealed by the closure for its note. Absent (older row): the generic label. */
  closureFamilies?: readonly string[];
  smartClosure?: { caseVersion: number };
  smartHandoffNote?: string;
  /** SAV-190 (review Astra 04/12, point 2): the hand-back of a person's assignment to the V2 owner the agent did not take: the date of THAT assignment.
   * The executor writes only while it is still the ticket's latest owner change (`expectedOwnerSince`), and (Ugo 04/12) writes the stage alone: the owner
   * is never touched, so a person who takes the ticket between the executor's last read and its PATCH keeps it. */
  ownerReturnSince?: string;
}>;

const fault = (code: string): never => { throw new Error(`SAV_TICKET_STAGE_${code}`); };
const TICKET = /^[0-9]{1,30}$/;
const OWNER = /^[0-9]{1,20}$/;

/**
 * The executor intent: the stage to reach and the V2 owner to keep. `expectedOwnerId` is the ticket's owner the verification must still find (the pole A rule: only the V2
 * owner's ticket is moved, and a person who took it in the meantime makes the write « not applied », never confirmed).
 */
export function buildTicketStageIntent(plan: CaseTicketStageIntent, v2OwnerId: string, ownerReturnSince?: string): EffectIntent {
  if (!TICKET.test(plan.ticketId) || !OWNER.test(v2OwnerId) || !plan.key.startsWith(TICKET_STAGE_KEY_PREFIX) || !/^[A-Za-z0-9_-]{1,40}$/.test(plan.stageId)) return fault("INTENT_INVALID");
  return {
    kind: "ticket_stage", permission: SAV_CASE_EFFECT_PERMISSIONS.stage, key: plan.key, ticketId: plan.ticketId, sourceMessageId: plan.caseId,
    // Ugo (04/12, SAV-190): the hand-back of a person's assignment the agent did not take never touches the owner (« Nouveau » and the note only).
    properties: plan.target === "handoff" && !ownerReturnSince ? { hs_pipeline_stage: plan.stageId, hubspot_owner_id: "" } : { hs_pipeline_stage: plan.stageId }, expectedOwnerId: v2OwnerId,
    ...(plan.target === "handoff" && ownerReturnSince ? { expectedOwnerSince: ownerReturnSince } : {}),
  };
}

export const ticketStageTarget = (intent: Pick<EffectIntent, "key">): CaseTicketStageTarget | null =>
  /^case-stage:[^:]+:waiting_customer:/.test(intent.key) ? "waiting_customer" : /^case-stage:[^:]+:closed:/.test(intent.key) ? "closed"
    : /^case-stage:[^:]+:handoff:/.test(intent.key) ? "handoff" : null;
