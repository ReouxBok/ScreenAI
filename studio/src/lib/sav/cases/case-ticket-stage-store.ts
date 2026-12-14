// V2 ticket states (local, OFF): admission, driver and pass of the `ticket_stage` effect, on the EXISTING executor and ledger.
// There is one executor (`intake/executor.ts::executeIntakePass`) and one ledger (`sav.intake_effects` + its journal); this file only says what is different for a stage:
//   admission  `case-ticket-stage-queue.ts` (kept apart: the reply driver calls it inside the receipt transaction).
//   driver     what is checked before every plan, marker and send: A's gate (`decideCaseTicketStage`) on facts read just now (mode, pauses, the CRM owner, the case, a customer
//              mail recorded since the reply), the permission, the lease. A stage already engaged (marker, ack, uncertain) is only verified.
//   pass       `runCaseTicketStagePass`: the open stages, oldest first.
//   note       SAV-92 (Ugo 16/11): once a « closed » stage is CONFIRMED, the same execution writes ONE closure note (`note:<case>:closed-summary.cycle-<n>`, hidden
//              marker) through the existing case note effect, only under `SAV_V2_REPLY_NOTE=on` and `append_case_note`, behind the same guard as the stage.
// Nothing here is called by a route, a cron or an action. OFF until `SAV_V2_TICKET_STAGES=on` AND the execution policy grants `set_case_ticket_stage`.
import "server-only";
import { parkCaseEffect } from "../recovery-cutoff";
import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, like, lt, lte, notExists, or, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { savCaseEvents, savCaseEffectExecutions, savIntakeEffectJournal, savIntakeEffects } from "@/db/schema";
import { decryptSavPayload } from "../crypto";
import { readSavAgentPause, SAV_AGENT_PAUSE_CODES, savAgentPauseCode, type SavAgentPauseState } from "../intake/agent-pause";
import { intakeExecutionConfig, readIntakeExecutionAuthority } from "../intake/execution-policy";
import { deferExecutionEffect, executionJournal, type ExecutionLease, type ExecutionTx } from "../intake/execution-store";
import { executeIntakePass, type PassDriver } from "../intake/executor";
import type { Effect, EffectIntent, Execution, ExecutionOptions, ExecutionPayload, ExecutorAdapters } from "../intake/execution-types";
import { savIntakeRuntimeConfig } from "../intake/runtime-contract";
import { ownedExecution, settleVerification } from "./case-effect-driver";
import { caseEffectSchemaInstalled } from "./case-effect-recovery";
import { buildTicketStageIntent, TICKET_STAGE_KEY_PREFIX, type TicketStagePayload } from "./case-ticket-stage";
import { agentRepliedAfter, caseTeamPartPending, lastCustomerInboundAt, legacyHandBackStage, openHandoffVersion, stageIsOwnerHandBack } from "./case-ticket-stage-queue";
import { createCaseTicketStageAdapters, TICKET_STAGE_NOT_APPLIED_PREFIX } from "./case-ticket-stage-hubspot";
import { v2HubspotOwnerId } from "./intake-boundary";
import { lockCaseForWrite, readCase } from "./case-store";
import { readCaseTicketId, type CaseTicketOwnerPort } from "./case-ticket-owner";
import { caseHandoffStageEnabled, customerReplyStageMode, decideCaseTicketStage, planCaseTicketStage, readCaseTicketStageConfig, type CustomerReturnOwnerNow } from "./customer-return";
import { buildCaseNoteAssociateIntent, buildCaseNoteIntent, type CaseNoteCreateIntent } from "./case-effect-intents";
import { caseNoteAssociationKey, caseNoteKey, caseReplyKey, SAV_CASE_EFFECT_PERMISSIONS } from "./case-effects";
import { SMART_CLOSURE_NOTE, smartCloseEnabled } from "./case-terminal-reply";
import { caseClosureNoteInteractionId, caseClosureNoteText, caseHandoffNoteInteractionId, caseReplyNoteEnabled, caseThreadlessHandoffNoteText } from "./case-reply-summary-note";
import { createIntakeExecutorAdapters } from "../intake/execution-adapters";

const NOTE_KINDS = new Set(["note_create", "note_associate"]);
const ENGAGED_STATES: readonly string[] = ["dispatched", "acked", "uncertain"];
const ackOf = (effect: Effect) => effect.ackCiphertext ? decryptSavPayload<{ id?: string }>(effect.ackCiphertext) : null;
/** SAV-92 (16/11): the closure note's two ledger keys, for a « closed » stage only (null otherwise: a « waiting » stage writes no note). */
export function closureNoteKeys(payload: TicketStagePayload, caseId: string) {
  if (payload.intent.target !== "closed" || payload.trigger.kind !== "resolution_recorded") return null;
  const interactionId = caseClosureNoteInteractionId(payload.trigger.cycle);
  return { interactionId, create: caseNoteKey(caseId, interactionId), associate: caseNoteAssociationKey(caseId, interactionId) };
}

/**
 * SAV-99 (19/11): the hand-over note's two ledger keys, for the « handoff » stage of a case WITHOUT any mail only (a ticket a person gave the agent and the agent
 * did not take); null otherwise: a mail case's hand-over writes no note here, exactly as before.
 */
export function handoffNoteKeys(payload: TicketStagePayload, caseId: string, threadIds: readonly string[]) {
  if (payload.intent.target !== "handoff" || payload.trigger.kind !== "handoff_recorded" || threadIds.length && !payload.smartHandoffNote) return null;
  const interactionId = caseHandoffNoteInteractionId(payload.trigger.caseVersion);
  return { interactionId, create: caseNoteKey(caseId, interactionId), associate: caseNoteAssociationKey(caseId, interactionId) };
}

const LEASE_MS = 80_000;
/** After this many refusals by HubSpot itself (nothing written) the effect is no longer taken back: it is verified and left to a person. */
export const TICKET_STAGE_NOT_APPLIED_RETRIES = 3;
const fault = (code: string): never => { throw Error(`SAV_TICKET_STAGE_${code}`); };
const code = (error: unknown) => (error instanceof Error ? error.message : "UNKNOWN_ERROR").replace(/[^A-Z0-9_.:-]/gi, "_").slice(0, 160);
const payloadOf = (row: typeof savCaseEffectExecutions.$inferSelect) => decryptSavPayload<TicketStagePayload>(row.payloadCiphertext);
const effectIntent = (effect: Effect) => decryptSavPayload<EffectIntent>(effect.intentCiphertext);
const level = (state: SavAgentPauseState) => state.invalid ? "invalid" as const : state.level;

// ---------------------------------------------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------------------------------------------

export type TicketStageDriverDeps = Readonly<{
  env: () => Record<string, string | undefined>;
  /** The CRM owner of the ticket, read now (A's `ticketOwnerPort` fits). Absent or failing = `unknown`: new work is held, a stage already engaged is only verified. */
  readTicketOwner?: CaseTicketOwnerPort | undefined;
}>;

async function ownerNowOf(port: CaseTicketOwnerPort | undefined, ticketId: string | null): Promise<CustomerReturnOwnerNow> {
  if (typeof port !== "function" || ticketId === null || !/^[0-9]{1,30}$/.test(ticketId)) return "unknown";
  try {
    const reading = await port({ ticketId });
    return reading === "v2" || reading === "human" || reading === "none" ? reading : "unknown";
  } catch { return "unknown"; }
}

export function createTicketStageDriver(deps: TicketStageDriverDeps): PassDriver {
  const payloads = new WeakMap<ExecutionLease, TicketStagePayload>();
  const caseIds = new WeakMap<ExecutionLease, string>();
  /** Set by the guard once the CURRENT owner was read for the ledger write that follows; consumed by the lease's check of that write. A ledger write with no reading is held. */
  const ownerRead = new WeakMap<ExecutionLease, CustomerReturnOwnerNow>();
  const handBacks = new WeakMap<ExecutionLease, boolean>();
  /** SAV-190 r8: this stage hands back a person's assignment (its flag, or a stage queued by `main`: its provenance read on the case), read once per lease. */
  async function ownerHandBackOf(lease: ExecutionLease, threadIds?: readonly string[]) {
    const known = handBacks.get(lease);
    if (known !== undefined) return known;
    const caseId = caseIds.get(lease)!;
    const value = await stageIsOwnerHandBack(requireDb(), caseId, threadIds ?? (await readCase(caseId))?.threadIds ?? [], payloads.get(lease)!);
    handBacks.set(lease, value);
    return value;
  }

  /**
   * Under the execution lock and the case lock (the order of the reply driver), in the transaction that writes a plan or a marker: pole A's gate on the facts read now. A person
   * who took the case or the ticket, a customer mail recorded after the reply (for « waiting »), a case that moved on (resolved, reopened, sensitive) cancels it for good; the
   * mode, a pause or an unreadable owner only hold it.
   */
  async function fence(tx: ExecutionTx, lease: ExecutionLease, ownerNow: CustomerReturnOwnerNow) {
    if (!await ownedExecution(tx, lease)) return fault("LEASE_LOST");
    const payload = payloads.get(lease)!, caseId = caseIds.get(lease)!;
    const config = readCaseTicketStageConfig(deps.env());
    const pause = { intake: level(await readSavAgentPause(tx, "intake")), v2: level(await readSavAgentPause(tx, "v2")) };
    const snapshot = await lockCaseForWrite(tx, caseId);
    const { intent } = payload;
    if (payload.smartClosure) {
      if (!smartCloseEnabled(deps.env())) return fault("HOLD_SMART_CLOSE_OFF");
      const [newInput] = await tx.select({ id: savCaseEvents.id }).from(savCaseEvents).where(and(
        eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.kind, "inbound_confirmed"), gt(savCaseEvents.caseVersion, payload.smartClosure.caseVersion),
      )).limit(1);
      if (newInput) return fault("CANCELLED_NEW_INPUT");
    }
    if (payload.trigger.kind === "j2_confirmed" && deps.env().SAV_V2_J2_CONTEXTUAL !== "on") return fault("HOLD_J2_CONTEXTUAL_OFF");
    // SAV-92 (17/11): the hand-over stage's own switch, turned off since the plan: held, nothing lost (never cancelled by the switch alone).
    const handoff = payload.trigger.kind === "handoff_recorded";
    if (handoff && !caseHandoffStageEnabled(deps.env())) return fault("HOLD_HANDOFF_STAGE_OFF");
    // SAV-224: « Nouveau » after a customer reply, under its own setting: turned off since the plan, held (never cancelled by the switch alone).
    const customerReply = payload.trigger.kind === "customer_reply_recorded";
    if (customerReply && customerReplyStageMode(deps.env()) !== "on") return fault("HOLD_CUSTOMER_REPLY_STAGE_OFF");
    const transfer = snapshot.body.handoff?.smartTransfer;
    if (handoff && ownerNow === "v2" && transfer?.sent && transfer.inputKey.startsWith("ticket:")) {
      // Logging the confirmed first mail in HubSpot still requires the V2 owner.
      const [firstMail] = await tx.select({ state: savCaseEffectExecutions.state }).from(savCaseEffectExecutions)
        .where(eq(savCaseEffectExecutions.replyKey, caseReplyKey(caseId, transfer.inputKey)));
      if (firstMail && firstMail.state !== "confirmed" && firstMail.state !== "refused")
        return fault("HOLD_FIRST_MAIL_CRM_PENDING");
    }
    // What the execution was sealed for must still be what A's rule plans now (same ticket, same key, same stage): otherwise the case or the configuration moved.
    let still = false;
    try {
      const handoffVersion = handoff ? await openHandoffVersion(tx, snapshot) : undefined;
      const planned = planCaseTicketStage({
        config, caseId, ticketId: snapshot.ticketId, case: { owner: snapshot.owner, phase: snapshot.phase, sensitivity: snapshot.sensitivity, cycle: snapshot.body.cycle,
        ...(!handoff && await caseTeamPartPending(tx, snapshot) ? { teamPartPending: true } : {}), ...(handoffVersion === undefined ? {} : { handoffVersion }) },
        trigger: payload.trigger, lastCustomerInboundAt: null, ...(handoff ? { handoffStage: true } : {}),
        // SAV-224: an agent reply observed since the customer mail cancels « Nouveau » for good: « attente de contact » is the latest intent.
        ...(payload.trigger.kind === "customer_reply_recorded" ? { customerReplyStage: true, agentRepliedSince: await agentRepliedAfter(tx, caseId, payload.trigger.caseVersion) } : {}),
      });
      still = planned.plan && planned.intent.key === intent.key && planned.intent.stageId === intent.stageId && planned.intent.ticketId === intent.ticketId;
    } catch { still = false; }
    const lastInbound = await lastCustomerInboundAt(tx, caseId);
    const repliedSince = (payload.trigger.kind === "reply_confirmed" || payload.trigger.kind === "j2_confirmed") && lastInbound !== null && Date.parse(lastInbound) > Date.parse(payload.trigger.sentAt);
    if (payload.trigger.kind === "j2_confirmed") {
      const [newInput] = await tx.select({ id: savCaseEvents.id }).from(savCaseEvents).where(and(
        eq(savCaseEvents.caseId, caseId), eq(savCaseEvents.kind, "inbound_confirmed"), gt(savCaseEvents.caseVersion, payload.trigger.caseVersion),
      )).limit(1);
      if (repliedSince || newInput) return fault("CANCELLED_NEW_INPUT");
    }
    const decision = decideCaseTicketStage("planned", intent.target, { config, pause, ownerNow, caseStillTarget: still, customerRepliedSince: repliedSince });
    if (decision.action === "hold") return fault(`HOLD_${decision.code.toUpperCase()}`);
    if (decision.action === "cancel") return fault(`CANCELLED_${decision.code.toUpperCase()}`);
    // The lock waits above can cross the lease expiry: judged again against a clock read after the last of them.
    if (!await ownedExecution(tx, lease)) return fault("LEASE_LOST");
  }

  async function withdraw(lease: ExecutionLease, effect: Effect, reason: string) {
    return requireDb().transaction(async tx => {
      const owned = await ownedExecution(tx, lease);
      if (!owned) return false;
      const [back] = await tx.update(savIntakeEffects).set({ state: "planned", dispatchToken: null, dispatchedAt: null })
        .where(and(eq(savIntakeEffects.id, effect.id), eq(savIntakeEffects.state, "dispatched"), eq(savIntakeEffects.dispatchToken, lease.token),
          eq(savIntakeEffects.attemptId, effect.attemptId), isNull(savIntakeEffects.ackCiphertext))).returning();
      if (back) await executionJournal(tx, lease.row.id, "dispatch_withdrawn", { attemptId: back.attemptId, reason, dispatch: false }, back.id);
      return Boolean(back);
    });
  }
  /** After the marker and before the provider call, a refusal takes the effect back to `planned` (the proven no-send transition); otherwise it only refuses. */
  async function refuseNewWork(lease: ExecutionLease, refusal: string): Promise<never> {
    const [marked] = await requireDb().select().from(savIntakeEffects)
      .where(and(eq(savIntakeEffects.executionId, lease.row.id), eq(savIntakeEffects.state, "dispatched"), eq(savIntakeEffects.dispatchToken, lease.token), isNull(savIntakeEffects.ackCiphertext)));
    if (marked) await withdraw(lease, marked, `SAV_TICKET_STAGE_${refusal}`);
    return fault(refusal);
  }

  /** The guard of every plan, marker and the last look before HubSpot. */
  async function newWorkGuard(lease: ExecutionLease, options: Parameters<PassDriver["live"]>[1], permission: string) {
    for (const agent of ["intake", "v2"] as const) {
      const state = await readSavAgentPause(requireDb(), agent);
      if (savAgentPauseCode(state)) throw Error(SAV_AGENT_PAUSE_CODES[state.invalid ? "invalid" : state.level as "actions_paused" | "fully_paused"]);
    }
    if (options.signal.aborted) return fault("ABORTED");
    const { policy } = await readIntakeExecutionAuthority(options.config);
    if (!policy.mutations.includes(permission as typeof policy.mutations[number])) return fault("MUTATION_NOT_GRANTED");
    // SAV-92 (16/11): the closure note's switch, read again at the last look before its plan or its marker: `off` now takes it back (the next pass ends without it).
    if (permission === SAV_CASE_EFFECT_PERMISSIONS.note && !caseReplyNoteEnabled(deps.env())) return refuseNewWork(lease, "HOLD_REPLY_NOTE_OFF");
    // The CRM owner NOW, outside any transaction; the local facts are judged right after it.
    const ownerNow = await ownerNowOf(deps.readTicketOwner, await readCaseTicketId(caseIds.get(lease)!));
    try {
      await requireDb().transaction(tx => fence(tx, lease, ownerNow));
    } catch (error) {
      const refusal = /^SAV_TICKET_STAGE_((?:CANCELLED|HOLD)_[A-Z0-9_]+)$/.exec(error instanceof Error ? error.message : "");
      if (refusal) return refuseNewWork(lease, refusal[1]!);
      throw error;
    }
    ownerRead.set(lease, ownerNow);
  }

  /**
   * SAV-92 (decision of Ugo, 16/11): after a CONFIRMED « closed » stage, ONE closure note on the ticket, through the existing case note effect (create, then associate
   * from the confirmed creation's object id). So the note exists only for a closure durably planned AND applied, never for an intention. A planned row is returned as
   * stored (never rebuilt). A NEW write (plan or marker) needs `SAV_V2_REPLY_NOTE=on` and `append_case_note` in the signed policy; its guard then reads the pauses,
   * the V2 owner now and that the case is still resolved on this cycle (a new customer mail reopening it cancels the note). A row already engaged is only verified.
   */
  async function nextClosureNoteIntent(lease: ExecutionLease, effects: readonly Effect[], stage: Effect, options: Parameters<PassDriver["nextIntent"]>[2]): Promise<EffectIntent | null> {
    const payload = payloads.get(lease)!, caseId = caseIds.get(lease)!;
    const keys = closureNoteKeys(payload, caseId);
    if (!keys) return null;
    const created = effects.find(effect => effect.businessKey === keys.create), associated = effects.find(effect => effect.businessKey === keys.associate);
    const stopped = !caseReplyNoteEnabled(deps.env());
    const newWrite = (effect: Effect | undefined) => !effect || effect.state === "planned";
    if (!created || created.state !== "confirmed") {
      if (stopped && newWrite(created)) return null;
      if (created) return effectIntent(created);
      const { policy } = await readIntakeExecutionAuthority(options.config);
      if (!policy.mutations.includes(SAV_CASE_EFFECT_PERMISSIONS.note)) return null;
      // The note's date is the stage's confirmation (stored with the plan, so a replay finds the same row).
      const at = new Date(stage.confirmedAt ?? stage.createdAt).toISOString();
      return buildCaseNoteIntent({ caseId, interactionId: keys.interactionId, ticketId: payload.intent.ticketId, sourceMessageId: caseId,
        text: payload.smartClosure ? SMART_CLOSURE_NOTE : caseClosureNoteText(payload.closureFamilies ?? []), at }) as unknown as EffectIntent;
    }
    if (associated?.state === "confirmed") return null;
    if (stopped && newWrite(associated)) return null;
    if (associated) return effectIntent(associated);
    const objectId = ackOf(created)?.id;
    if (!objectId) return fault("NOTE_ACK_MISSING");
    return buildCaseNoteAssociateIntent({ caseId, interactionId: keys.interactionId, created: effectIntent(created) as unknown as CaseNoteCreateIntent, createEffectId: created.id, objectId }) as unknown as EffectIntent;
  }

  /**
   * SAV-99 (Ugo 19/11): BEFORE the hand-over stage of a case without mail, ONE short note on the ticket with the reason the agent did not take it, through the
   * existing case note effect (create, then associate). Before, not after: the stage removes the V2 owner, and every write of this driver needs the V2 owner on the
   * ticket. Same rules as the closure note: a stored row is returned as stored, a NEW write needs `SAV_V2_REPLY_NOTE=on` and `append_case_note`; without them the
   * stage goes on alone (the ticket must go back to the team whatever the note). Null: no note (anymore) before the stage.
   */
  async function nextHandoffNoteIntent(lease: ExecutionLease, effects: readonly Effect[], options: Parameters<PassDriver["nextIntent"]>[2]): Promise<EffectIntent | null> {
    const payload = payloads.get(lease)!, caseId = caseIds.get(lease)!;
    if (payload.trigger.kind !== "handoff_recorded") return null;
    const snapshot = await readCase(caseId);
    const keys = snapshot ? handoffNoteKeys(payload, caseId, snapshot.threadIds) : null;
    if (!snapshot || !keys) return null;
    const created = effects.find(effect => effect.businessKey === keys.create), associated = effects.find(effect => effect.businessKey === keys.associate);
    const stopped = !caseReplyNoteEnabled(deps.env());
    const newWrite = (effect: Effect | undefined) => !effect || effect.state === "planned";
    // SAV-190 r7 (review Astra r6, point 3b): the hand-back of an assignment the agent did not take is done only with its note. Its note cannot follow the stage (the
    // stage clears Setup, and every write of this driver needs Setup on the ticket), so without the note the stage is HELD, never written alone: once the switch or
    // the right is back, the note then the stage, one PATCH. Any other hand-over keeps `main`'s rule (the stage goes on alone). r8 (review Astra r7, points 2
    // and 3): a stage queued by `main` is recognised by its provenance; and the owner is read before holding: a person who took the ticket meanwhile ends it
    // (`CANCELLED_OWNER_CHANGED`, theirs), it is never held for a note on their ticket.
    const withoutNote = async (code: string) => {
      if (!await ownerHandBackOf(lease, snapshot.threadIds)) return null;
      await newWorkGuard(lease, options, SAV_CASE_EFFECT_PERMISSIONS.stage);
      ownerRead.delete(lease);
      return fault(code);
    };
    if (!created || created.state !== "confirmed") {
      if (stopped && newWrite(created)) return await withoutNote("HOLD_REPLY_NOTE_OFF");
      if (created) return effectIntent(created);
      const { policy } = await readIntakeExecutionAuthority(options.config);
      if (!policy.mutations.includes(SAV_CASE_EFFECT_PERMISSIONS.note)) return await withoutNote("HOLD_NOTE_NOT_GRANTED");
      return buildCaseNoteIntent({ caseId, interactionId: keys.interactionId, ticketId: payload.intent.ticketId, sourceMessageId: caseId,
        text: payload.smartHandoffNote ?? caseThreadlessHandoffNoteText(snapshot.body.handoff?.reason), at: new Date().toISOString() }) as unknown as EffectIntent;
    }
    if (associated?.state === "confirmed") return null;
    if (stopped && newWrite(associated)) return await withoutNote("HOLD_REPLY_NOTE_OFF");
    if (associated) return effectIntent(associated);
    const objectId = ackOf(created)?.id;
    if (!objectId) return fault("NOTE_ACK_MISSING");
    return buildCaseNoteAssociateIntent({ caseId, interactionId: keys.interactionId, created: effectIntent(created) as unknown as CaseNoteCreateIntent, createEffectId: created.id, objectId }) as unknown as EffectIntent;
  }

  const driver: PassDriver = {
    async claim(executionId) {
      return requireDb().transaction(async (tx): Promise<{ lease: ExecutionLease } | { blocked: "occupied" | "before_recovery_cutoff" }> => {
        const now = new Date();
        const [row] = await tx.select().from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, executionId)).for("update");
        // Only a stage is claimed here: a reply or a notice has its own driver and a payload this one cannot read.
        if (!row || !row.replyKey.startsWith(TICKET_STAGE_KEY_PREFIX) || row.state === "confirmed" || row.state === "refused" || row.leaseUntil && row.leaseUntil > now) return { blocked: "occupied" };
        const payload = payloadOf(row);
        const trigger = payload.trigger;
        if (await parkCaseEffect(tx, row, {
          version: "caseVersion" in trigger ? trigger.caseVersion : payload.smartClosure?.caseVersion,
          replyKey: "replyKey" in trigger ? trigger.replyKey : undefined,
          snapshotAt: trigger.kind === "resolution_recorded" ? row.createdAt : undefined,
        })) return { blocked: "before_recovery_cutoff" };
        const token = randomUUID();
        const [claimed] = await tx.update(savCaseEffectExecutions).set({ leaseToken: token, leaseUntil: new Date(now.getTime() + LEASE_MS), state: "running", updatedAt: now })
          .where(eq(savCaseEffectExecutions.id, executionId)).returning();
        const lease: ExecutionLease = {
          row: { id: claimed.id, threadId: claimed.threadId, messageId: claimed.caseId, policyId: claimed.policyId, policyHash: claimed.policyHash } as unknown as Execution,
          token, payload: { keys: [] } as unknown as ExecutionPayload,
          caseEffect: {
            assertLocal: async t => {
              const ownerNow = ownerRead.get(lease);
              ownerRead.delete(lease);
              if (ownerNow === undefined) return fault("HOLD_OWNER_UNCHECKED");
              await fence(t, lease, ownerNow);
            },
            withdraw: (effect, reason) => withdraw(lease, effect, reason),
          },
        };
        payloads.set(lease, payload); caseIds.set(lease, claimed.caseId);
        return { lease };
      });
    },
    async adopt() { /* a stage is never re-planned against a newer run */ },
    async nextIntent(lease, effects, options) {
      const payload = payloads.get(lease)!;
      // SAV-190 r9 (review Astra r8): a hand-back of a person's assignment `main` queued, nothing sent yet: never run as queued, held here before any call
      // (0 note, 0 PATCH, never its priority) until the re-evaluation of its assignment cancels it and plans the hand-back again (`owner-handover.ts`,
      // `cancelLegacyHandBackStages`); one effect already engaged: only verified and finished, as today.
      if (await legacyHandBackStage(requireDb(), caseIds.get(lease)!, (await readCase(caseIds.get(lease)!))?.threadIds ?? [], payload, effects.map(effect => effect.state)) === "cancel")
        return fault("HOLD_LEGACY_REEVALUATION");
      const existing = effects.find(effect => effect.businessKey === payload.intent.key);
      // A ledger row that exists is what was planned: its stored intent is returned, never a rebuilt one.
      if (existing) return existing.state === "confirmed" ? nextClosureNoteIntent(lease, effects, existing, options) : effectIntent(existing);
      if (readCaseTicketStageConfig(deps.env()).mode !== "on") return fault("HOLD_STAGES_OFF");
      if (payload.trigger.kind === "handoff_recorded" && !caseHandoffStageEnabled(deps.env())) return fault("HOLD_HANDOFF_STAGE_OFF");
      const note = await nextHandoffNoteIntent(lease, effects, options);
      if (note) return note;
      const owner = v2HubspotOwnerId(deps.env());
      if (!owner) return fault("HOLD_OWNER_ID_MISSING");
      return buildTicketStageIntent(payload.intent, owner, await ownerHandBackOf(lease));
    },
    async preflight(lease, options, intent) {
      if (!intent) return;
      await newWorkGuard(lease, options, intent.permission);
    },
    async live(lease, options, permission) {
      // After a confirmation nothing is checked: a confirmed receipt does not depend on the world as it is now. A verification never comes here with a permission.
      if (!permission) return;
      await newWorkGuard(lease, options, permission);
    },
    applyVerification: settleVerification,
    /**
     * An error past the marker. HubSpot's own rejection (nothing written) takes the effect back to `planned`, a bounded number of times; anything else (a lost answer, a timeout,
     * an unclear answer) leaves it uncertain: it is only verified from then on, whoever owns the ticket.
     */
    async deferEffect(lease, seen, reason) {
      if (reason.startsWith(TICKET_STAGE_NOT_APPLIED_PREFIX)) {
        const [{ n }] = await requireDb().select({ n: sql<number>`count(*)::int` }).from(savIntakeEffectJournal)
          .where(and(eq(savIntakeEffectJournal.executionId, lease.row.id), eq(savIntakeEffectJournal.kind, "dispatch_withdrawn"))) as [{ n: number }];
        if (n < TICKET_STAGE_NOT_APPLIED_RETRIES && await withdraw(lease, seen, reason)) return;
      }
      await requireDb().transaction(async tx => {
        const owned = await ownedExecution(tx, lease);
        if (!owned) return;
        const [fresh] = await tx.select().from(savIntakeEffects).where(and(eq(savIntakeEffects.id, seen.id), eq(savIntakeEffects.executionId, lease.row.id))).for("update");
        if (!fresh || owned.leaseUntil <= new Date() || fresh.attemptId !== seen.attemptId || fresh.dispatchToken !== lease.token || fresh.state === "planned" || fresh.state === "confirmed") return;
        await deferExecutionEffect(fresh, reason, tx);
      });
    },
    async finish(lease, effects) {
      const payload = payloads.get(lease)!;
      await requireDb().transaction(async tx => {
        const owned = await ownedExecution(tx, lease);
        if (!owned) return fault("LEASE_LOST");
        const stage = effects.find(effect => effect.businessKey === payload.intent.key);
        const [fresh] = stage ? await tx.select().from(savIntakeEffects).where(eq(savIntakeEffects.id, stage.id)).for("share") : [];
        if (!fresh || fresh.state !== "confirmed") return fault("RECEIPT_MISSING");
        // SAV-92 (16/11): a closure note engaged (marker, ack, uncertain) is never left behind: the execution stays open and it is only verified.
        const keys = closureNoteKeys(payload, caseIds.get(lease)!);
        const noteRows = keys ? effects.filter(effect => effect.businessKey === keys.create || effect.businessKey === keys.associate) : [];
        if (noteRows.some(effect => ENGAGED_STATES.includes(effect.state))) return fault("NOTE_RECEIPT_MISSING");
        await tx.update(savCaseEffectExecutions).set({ state: "confirmed", leaseToken: null, leaseUntil: null, reason: null, updatedAt: new Date() })
          .where(and(eq(savCaseEffectExecutions.id, lease.row.id), eq(savCaseEffectExecutions.leaseToken, lease.token)));
        const noteDone = noteRows.length === 2 && noteRows.every(effect => effect.state === "confirmed");
        await executionJournal(tx, lease.row.id, "execution_confirmed", { stageEffectId: fresh.id,
          ...(keys ? { note: noteDone ? "confirmed" : "not_written", ...(noteRows.length ? { noteEffectIds: noteRows.map(effect => effect.id) } : {}) } : {}) });
      });
    },
    async end(lease, state, reason) {
      await requireDb().transaction(async tx => {
        // A cancellation is final (the key is never reused); a hold, a pause or an uncertainty keeps the execution open.
        const cancelled = reason.startsWith("SAV_TICKET_STAGE_CANCELLED_");
        // SAV-92 (16/11): a cancellation that reaches only the closure note (the stage itself is already CONFIRMED, e.g. a customer mail reopened the case before
        // the note) drops the note and keeps the execution confirmed: the ticket was closed; nothing else is written.
        const payload = payloads.get(lease);
        const [stageDone] = cancelled && payload ? await tx.select({ id: savIntakeEffects.id }).from(savIntakeEffects)
          .where(and(eq(savIntakeEffects.executionId, lease.row.id), eq(savIntakeEffects.businessKey, payload.intent.key), eq(savIntakeEffects.state, "confirmed"))) : [];
        const [row] = await tx.update(savCaseEffectExecutions).set({
          state: stageDone ? "confirmed" : cancelled ? "refused" : state, reason: reason.slice(0, 200), leaseToken: null, leaseUntil: null, updatedAt: new Date(),
        }).where(and(eq(savCaseEffectExecutions.id, lease.row.id), eq(savCaseEffectExecutions.leaseToken, lease.token))).returning({ id: savCaseEffectExecutions.id });
        await executionJournal(tx, lease.row.id, row ? (stageDone ? "closure_note_cancelled" : cancelled ? "ticket_stage_cancelled" : "pass_waiting") : "obsolete_pass", { state, reason });
      });
    },
  };
  return driver;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Pass
// ---------------------------------------------------------------------------------------------------------------------------------

const OPEN = ["pending", "running", "waiting", "uncertain"] as const;
const ENGAGED = ["dispatched", "acked", "uncertain"] as const;

/**
 * Open stages a pass may take now, oldest first: the lease is free, and either nothing is engaged yet (a plan, a marker and a send are due) or an engaged effect is due for its
 * read-only verification (fewer than five reads, its schedule reached). An engaged effect that used its five reads is not listed: nothing resets it, a person looks.
 */
export async function pendingTicketStageExecutions(limit = 5, now = new Date()) {
  const e = savCaseEffectExecutions, db = requireDb();
  const engaged = db.select({ one: sql`1` }).from(savIntakeEffects).where(and(eq(savIntakeEffects.executionId, e.id), inArray(savIntakeEffects.state, [...ENGAGED])));
  const engagedDue = db.select({ one: sql`1` }).from(savIntakeEffects).where(and(eq(savIntakeEffects.executionId, e.id), inArray(savIntakeEffects.state, [...ENGAGED]),
    lt(savIntakeEffects.reconcileAttempts, 5), or(isNull(savIntakeEffects.nextReconcileAt), lte(savIntakeEffects.nextReconcileAt, now))));
  return db.select({ id: e.id }).from(e).where(and(
    like(e.replyKey, `${TICKET_STAGE_KEY_PREFIX}%`), inArray(e.state, [...OPEN]), or(isNull(e.leaseUntil), lte(e.leaseUntil, now)),
    or(notExists(engaged), sql`exists ${engagedDue}`),
  )).orderBy(asc(e.updatedAt), asc(e.id)).limit(Math.min(Math.max(Math.trunc(limit), 1), 20));
}

/** SAV-232: the refusal the hand-over got before 14/12 on a ticket WITHOUT owner (read as « the owner changed »). */
const TICKET_STAGE_OWNER_CHANGED_REFUSAL = "SAV_TICKET_STAGE_CANCELLED_OWNER_CHANGED";
const TICKET_STAGE_REOPENED_JOURNAL = "ticket_stage_reopened";
const REOPEN_BATCH = 20;

/**
 * SAV-232 (old stock → new code): a hand-over stage refused `CANCELLED_OWNER_CHANGED` is opened again ONCE (its journal entry), when nothing of its stage was
 * sent (no effect engaged, the stage not confirmed). The pass then judges it with today's rule on the owner read now: no owner → « Nouveau » and no owner; a
 * person → refused again, and never opened a second time. A confirmed note of the same execution stays confirmed (never written twice).
 */
async function reopenOwnerChangedHandoffStages(now = new Date()): Promise<number> {
  const e = savCaseEffectExecutions, db = requireDb();
  const engagedOrDone = db.select({ one: sql`1` }).from(savIntakeEffects).where(and(eq(savIntakeEffects.executionId, e.id),
    or(inArray(savIntakeEffects.state, [...ENGAGED]), and(eq(savIntakeEffects.businessKey, e.replyKey), eq(savIntakeEffects.state, "confirmed")))));
  const reopened = db.select({ one: sql`1` }).from(savIntakeEffectJournal)
    .where(and(eq(savIntakeEffectJournal.executionId, e.id), eq(savIntakeEffectJournal.kind, TICKET_STAGE_REOPENED_JOURNAL)));
  const rows = await db.select({ id: e.id }).from(e).where(and(like(e.replyKey, `${TICKET_STAGE_KEY_PREFIX}%:handoff:%`), eq(e.state, "refused"),
    eq(e.reason, TICKET_STAGE_OWNER_CHANGED_REFUSAL), notExists(engagedOrDone), notExists(reopened))).orderBy(asc(e.updatedAt), asc(e.id)).limit(REOPEN_BATCH);
  let count = 0;
  for (const { id } of rows) {
    const done = await db.transaction(async tx => {
      const [row] = await tx.update(e).set({ state: "pending", reason: null, leaseToken: null, leaseUntil: null, updatedAt: now })
        .where(and(eq(e.id, id), eq(e.state, "refused"), eq(e.reason, TICKET_STAGE_OWNER_CHANGED_REFUSAL))).returning({ id: e.id });
      if (row) await executionJournal(tx, id, TICKET_STAGE_REOPENED_JOURNAL, { reason: TICKET_STAGE_OWNER_CHANGED_REFUSAL });
      return Boolean(row);
    });
    if (done) count++;
  }
  return count;
}

export type TicketStageRuntimeDeps = Readonly<{
  env: () => Record<string, string | undefined>;
  network: typeof fetch;
  deadlineMs: number;
  limit?: number;
  readTicketOwner?: CaseTicketOwnerPort | undefined;
  /** Tests inject the runtime pins / policy the V1 environment would provide; by default they are read exactly like the case effects pass. */
  context?: Pick<ExecutionOptions, "runtime" | "policy">;
  adapters?: Pick<ExecutorAdapters, "dispatch" | "verify">;
  /** SAV-92: the closure note's adapters (tests inject them); by default the existing executor adapters, built only when a note is dispatched or verified. */
  hubspotNotes?: Pick<ExecutorAdapters, "dispatch" | "verify">;
  schemaInstalled?: () => Promise<boolean>;
}>;
export type TicketStagePassResult =
  | Readonly<{ skipped: "stages_off" | "execution_off" | "schema_absent" | "observation_required" | "nothing_due" | (string & {}) }>
  | Readonly<{ skipped: null; processed: ReadonlyArray<Readonly<{ executionId: string; state: string; reason: string | null }>> }>;

/** One bounded pass: the due stages, each on the existing executor with the stage driver. The HubSpot stage adapter is the only port of the executor that is ever called. */
export async function runCaseTicketStagePass(deps: TicketStageRuntimeDeps): Promise<TicketStagePassResult> {
  const env = deps.env();
  if (readCaseTicketStageConfig(env).mode !== "on") return { skipped: "stages_off" };
  let config: ReturnType<typeof intakeExecutionConfig>;
  try { config = intakeExecutionConfig(env); } catch (error) { return { skipped: code(error) }; }
  if (!config) return { skipped: "execution_off" };
  if (!await (deps.schemaInstalled ?? caseEffectSchemaInstalled)()) return { skipped: "schema_absent" };
  const db = requireDb();
  for (const agent of ["intake", "v2"] as const) {
    const pause = savAgentPauseCode(await readSavAgentPause(db, agent));
    if (pause) return { skipped: pause };
  }
  let context = deps.context;
  if (!context) {
    let runtime: ReturnType<typeof savIntakeRuntimeConfig>;
    try { runtime = savIntakeRuntimeConfig(env); } catch (error) { return { skipped: code(error) }; }
    if (!runtime) return { skipped: "observation_required" };
    try { context = { runtime, policy: (await readIntakeExecutionAuthority(config)).policy }; } catch (error) { return { skipped: code(error) }; }
  }
  const hubspot = deps.adapters ?? createCaseTicketStageAdapters({ network: deps.network, env: deps.env });
  const forbidden = (port: string) => async () => { throw Error(`SAV_TICKET_STAGE_FORBIDDEN_PORT_${port.toUpperCase()}`); };
  let notes = deps.hubspotNotes;
  const noteAdapters = () => notes ??= createIntakeExecutorAdapters({ network: deps.network, env: deps.env });
  const adapters: ExecutorAdapters = {
    // SAV-92 (16/11): the closure note goes to the existing executor's HubSpot note adapters; the stage to the stage adapter only.
    dispatch: (intent, signal) => NOTE_KINDS.has(intent.kind) ? noteAdapters().dispatch(intent, signal) : hubspot.dispatch(intent, signal),
    verify: (intent, ack, at, signal) => NOTE_KINDS.has(intent.kind) ? noteAdapters().verify(intent, ack, at, signal) : hubspot.verify(intent, ack, at, signal), readCrm: forbidden("readCrm"), gmailCurrent: forbidden("gmailCurrent"), gmailPermissions: forbidden("gmailPermissions"),
    scope: (() => { throw Error("SAV_TICKET_STAGE_FORBIDDEN_PORT_SCOPE"); }) as ExecutorAdapters["scope"],
  };
  const reopened = await reopenOwnerChangedHandoffStages().catch((error: unknown) => {
    console.warn("sav_v2_ticket_stage", { status: "reopen_failed", code: code(error) });
    return 0;
  });
  if (reopened) console.info("sav_v2_ticket_stage", { status: "reopened_owner_changed", count: reopened });
  const due = await pendingTicketStageExecutions(Math.min(Math.max(Math.trunc(deps.limit ?? 3), 1), 5));
  if (!due.length) return { skipped: "nothing_due" };
  const processed: Array<{ executionId: string; state: string; reason: string | null }> = [];
  for (const { id } of due) {
    // The budget is spent: no new execution is started (each one is re-listed by the next pass; an engaged one is only verified then).
    if (Date.now() >= deps.deadlineMs) break;
    const options: ExecutionOptions = { config, ...context, env: deps.env, adapters, signal: AbortSignal.timeout(Math.max(1, deps.deadlineMs - Date.now())) };
    await executeIntakePass(id, options, {}, createTicketStageDriver({ env: deps.env, readTicketOwner: deps.readTicketOwner }));
    const [row] = await db.select({ state: savCaseEffectExecutions.state, reason: savCaseEffectExecutions.reason }).from(savCaseEffectExecutions).where(eq(savCaseEffectExecutions.id, id));
    processed.push({ executionId: id, state: row?.state ?? "unknown", reason: row?.reason ?? null });
  }
  return { skipped: null, processed };
}
