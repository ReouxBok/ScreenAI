import "server-only";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, like, ne, or } from "drizzle-orm";
import { z } from "zod";
import { requireDb } from "@/db";
import { savCaseEffectExecutions, savCases, savIntakeExecutions, savMailboxes, savMessages, savThreads } from "@/db/schema";
import { requestSavGmail } from "../gmail";
import { crmAllowsLinkedOwnerHandoverReply, readSavOwnerHandoverTicket } from "../hubspot";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { intakeExecutionConfig, readIntakeExecutionAuthority } from "../intake/execution-policy";
import { normalizeEmailAddress } from "../policy";
import { readCaseByTicket, reopenReturnedCaseForAgent, restoreReturnedCase, returnCaseTicketToTeam, type CaseReopening, type CaseTx } from "./case-store";
import { caseAwaitsV2Attribution, SAV_CASE_OWNER_RETURN_COMMAND, type CaseAdmissionQualification, type CaseSnapshot } from "./case-types";
import { readCaseTicketStageConfig } from "./customer-return";
import { ownerHandoverMailRequest, recordCaseAfterConfirmedIntake, relayOwnerHandoverMail, relayPaused, v2HubspotOwnerId } from "./intake-boundary";
import { SAV_V2_OWNER_HANDOVER_PERMISSION, savV2OwnerHandoverEnabled } from "./owner-handover-config";
import {
  adoptLegacyOwnerHandovers, claimOwnerHandover, finishOwnerHandover, isHumanOwnerChange, listDueOwnerHandovers, ownerHandoverClaimIsCurrent,
  OWNER_HANDOVER_LEGACY_CAUSE, OWNER_HANDOVER_MAX_WAIT_MS, ownerHandoverFromMarker, ownerHandoverWaitCause, type OwnerHandoverTransition,
} from "./owner-handover-markers";
import { ownerHandoverActiveMs } from "./owner-handover-active-time";
import { ownerHandoverPollFloor } from "./owner-handover-poll";
import { readSavV2QualificationScope } from "./qualification-scope";
import { handBackOwnerHandoverTicket, startV2FromThreadlessTicket } from "./threadless-entry";
import { readOwnerHandoverContact, threadlessIdentityReason } from "./threadless-source";
import { savV2EntrySmartOn } from "./smart-entry-switch";
import { continueCaseAfterCommit, firstBlockEvidence, v2EntryRelayDeps } from "./v2-entry";
import { SAV_CASE_BLOCK_REGISTRY } from "./case-block-registry";
import { savCaseSensitiveWording } from "./investigation-return-qualify";
import { readAccessSkillMode } from "./access-skill/access-skill-rule";
import { decryptSavPayload } from "../crypto";
import { TICKET_STAGE_LEGACY_CANCELLED } from "./case-ticket-stage";
import { cancelLegacyHandBackStages } from "./case-ticket-stage-queue";

const MAILBOX = "contact@limova.ai";
type Env = Record<string, string | undefined>;
type Claim = NonNullable<Awaited<ReturnType<typeof claimOwnerHandover>>>;
type Options = { env?: Env; now?: () => Date; deadlineMs: number; catchUp?: boolean };

const gmailThreadSchema = z.object({ id: z.string(), messages: z.array(z.object({
  id: z.string().min(1), threadId: z.string(), labelIds: z.array(z.string()).optional(), internalDate: z.string().optional(),
  payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })) }).optional(),
})) });

async function readThreadEnd(threadId: string) {
  const thread = gmailThreadSchema.parse(await requestSavGmail<unknown>(MAILBOX,
    `threads/${encodeURIComponent(threadId)}?format=metadata&metadataHeaders=From`));
  if (thread.id !== threadId) throw Error("SAV_OWNER_HANDOVER_GMAIL_THREAD_MISMATCH");
  const messages = thread.messages.filter(message => !message.labelIds?.includes("DRAFT")).map(message => {
    const senders = message.payload?.headers.filter(header => header.name.toLowerCase() === "from") ?? [];
    const sender = senders.length === 1 ? normalizeEmailAddress(senders[0]!.value) : "";
    if (message.threadId !== threadId || !/^\d{1,16}$/.test(message.internalDate ?? "") || !sender.includes("@")) {
      throw Error("SAV_OWNER_HANDOVER_GMAIL_MESSAGE_UNREADABLE");
    }
    return { id: message.id, at: Number(message.internalDate), team: !!message.labelIds?.includes("SENT") || sender.endsWith("@limova.ai") };
  }).sort((left, right) => right.at - left.at);
  const last = messages[0], inbound = messages.filter(message => !message.team);
  if (!last || messages[1]?.at === last.at || !inbound[0] || inbound[0].at === inbound[1]?.at) return null;
  return { lastInboundId: inbound[0].id, lastInboundAt: inbound[0].at, teamLast: last.team };
}

async function linkedThreads(ticketId: string, current: CaseSnapshot | null, db: Pick<CaseTx, "select" | "selectDistinct">) {
  const executions = await db.selectDistinct({ threadId: savIntakeExecutions.threadId }).from(savIntakeExecutions)
    .where(eq(savIntakeExecutions.ticketId, ticketId)).limit(2);
  const known = [...new Set([...(current?.threadIds ?? []), ...executions.map(row => row.threadId)])];
  if (known.length > 1) return null;
  const threads = await db.select({ thread: savThreads, mailbox: savMailboxes }).from(savThreads)
    .innerJoin(savMailboxes, eq(savMailboxes.id, savThreads.mailboxId))
    .where(or(eq(savThreads.hubspotTicketId, ticketId), known.length ? inArray(savThreads.id, known) : undefined))
    .limit(2);
  // A dangling stored case/execution link is an unreadable existing thread.
  if (known.length && !threads.some(row => row.thread.id === known[0])) return null;
  return threads;
}

async function lastStoredInbound(threadId: string, db: Pick<CaseTx, "select">) {
  const [message] = await db.select({ id: savMessages.id, gmailId: savMessages.gmailMessageId })
    .from(savMessages).where(and(eq(savMessages.threadId, threadId), eq(savMessages.direction, "inbound")))
    .orderBy(desc(savMessages.receivedAt), desc(savMessages.createdAt), desc(savMessages.id)).limit(1);
  return message;
}

async function openHandoverTicket(input: OwnerHandoverTransition, ownerId: string, env: Env): Promise<
  { skipped: string } | { ticket: Awaited<ReturnType<typeof readSavOwnerHandoverTicket>> }
> {
  const ticket = await readSavOwnerHandoverTicket(input.ticketId);
  if (ticket.archived) return { skipped: "ticket_closed" } as const;
  // SAV-99 (Ugo 19/11): the HubSpot category is often wrong, so it never decides the entry. The ticket's content does (V2 entry / Access skill,
  // sensitive topics to the team); a ticket the agent does not take goes back to the team (`threadless-entry.ts`).
  const { hubspot_owner_id, hs_pipeline, hs_pipeline_stage } = ticket.properties;
  if (hubspot_owner_id !== ownerId) return { skipped: "owner_changed" } as const;
  const config = readCaseTicketStageConfig(env), stages = SAV_HUBSPOT_SUPPORT.stages;
  if (hs_pipeline !== SAV_HUBSPOT_SUPPORT.pipelineId) return { skipped: "outside_support" } as const;
  if (hs_pipeline_stage === stages.closed || (config.mode === "on" && hs_pipeline_stage === config.closed)) return { skipped: "ticket_closed" } as const;
  const openStages: string[] = [stages.new, stages.awaitingContact, stages.awaitingTeam];
  if (config.mode === "on") openStages.push(config.waitingCustomer);
  if (!openStages.includes(hs_pipeline_stage)) return { skipped: "stage_unverified" } as const;

  // A later change away and back may already exist in HubSpot while its webhook is still in flight.
  // The history must confirm the same transition, not just the same current value.
  const latest = ticket.latestOwner;
  if (!latest || Date.parse(latest.timestamp) < Date.parse(input.observedAt)) throw Error("SAV_OWNER_HANDOVER_HISTORY_UNREADABLE");
  if (latest.value !== ownerId || !isHumanOwnerChange(latest.sourceType)
    || Date.parse(latest.timestamp) !== Date.parse(input.observedAt)) return { skipped: "owner_transition_changed" } as const;
  return { ticket };
}

/**
 * SAV-99 (Ugo 19/11): the agent's own reading of a handed-over mail V1 never executed. Sensitive wording, a sender who is not the ticket's one contact, or a mail
 * no active block takes: the ticket goes back to the team. Otherwise the block evidence of the V2 entry (Access skill or detectors, block scope, approved rules)
 * on the stored mail, and the identity of the ticket's contact. A HubSpot read that fails throws (asked again later).
 */
async function manualQualification(messageId: string, ticketId: string, env: Env): Promise<{ handBack: string } | { qualification: CaseAdmissionQualification }> {
  const [message] = await requireDb().select({ gmailId: savMessages.gmailMessageId, from: savMessages.fromEmail, subject: savMessages.subject, body: savMessages.bodyCiphertext })
    .from(savMessages).where(and(eq(savMessages.id, messageId), eq(savMessages.direction, "inbound")));
  if (!message?.gmailId) return { handBack: "thread_unreadable" };
  const text = decryptSavPayload<{ text?: unknown }>(message.body)?.text;
  if (typeof text !== "string" || !text.trim()) return { handBack: "thread_unreadable" };
  // As at every entry: under SAV-97 `on` the Access skill reads sensitivity itself (a sensitive reading admits nobody); before it, the lexical veto.
  // SAV-118 (N5): under `SAV_V2_ENTRY_SMART=on` no word list is read at the door; the smart brain judges sensitivity (contract V1→V2, `smart-entry-switch.ts`).
  const smart = savV2EntrySmartOn(env);
  if (!smart && readAccessSkillMode(env) !== "on" && savCaseSensitiveWording(text, message.subject)) return { handBack: "sensitive_request" };
  const read = await readOwnerHandoverContact(ticketId, env);
  if (!read.contact) return { handBack: threadlessIdentityReason(read.reason, env) };
  if (read.contact.email !== normalizeEmailAddress(message.from)) return { handBack: "identity_mismatch" };
  const request = ownerHandoverMailRequest(message.gmailId);
  const requests = await firstBlockEvidence(env, messageId, message.gmailId, [request], SAV_CASE_BLOCK_REGISTRY,
    { run: { runId: null, runVersion: null }, accessSkillCompute: "always" });
  // A reading nobody takes (no block; under `SAV_V2_ENTRY_SMART=on`, no support request) goes back to the team.
  if (requests.every(row => row.provenance.kind === "team_part")) return { handBack: "no_block_match" };
  return { qualification: { requests, identity: { status: "confirmed", source: { type: "hubspot_object", id: read.contact.id } }, crmContext: "complete", teamSignals: [] } };
}

/**
 * SAV-190 (Ugo 03/12, model r6 of 04/12): the outcomes of a cause that passes (pause, missing right or authority, threadless entry unavailable, a read that
 * failed, a hand-back that cannot be written yet: switched off, paused, no right). The handover waits (`finishOwnerHandover(..., true)`), its attempt
 * given back; once its active time (computed, `owner-handover-active-time.ts`) reaches OWNER_HANDOVER_MAX_WAIT_MS its ticket is handed back. A hand-back
 * requested (`handed_back:<reason>`) waits too, until HubSpot confirms its stage (`settleHandBack`): never lost, never ended on a switch.
 */
const WAIT_OUTCOMES: ReadonlySet<string> = new Set([
  "paused", "authority_missing", "permission_missing", "unavailable", "superseded_or_paused", "read_failed", "new_thread_off", OWNER_HANDOVER_LEGACY_CAUSE,
]);
const HANDED_BACK = "handed_back:";
export const ownerHandoverWaits = (status: string) => WAIT_OUTCOMES.has(status) || status.startsWith("handback_") || status.startsWith(HANDED_BACK);

// SAV-99 (Ugo 19/11): a ticket the agent does not take goes back to the team, once, with no mail (`handBackOwnerHandoverTicket`).
// SAV-190 (review Astra 03/12, P1-2): a ticket that already has a case goes back on that case (`returnCaseTicketToTeam`: « Nouveau », no owner, note).
// SAV-190 (review Astra 04/12, point 2): HubSpot is read again right before any hand-back (after the wait no read may have happened since the assignment): a
// person who took the ticket, or a later assignment whose webhook is missing, is never undone by this older one. The stage executor reads the owner again
// just before its PATCH: still Setup, « Nouveau » and no owner; a person, nothing (`caseTicketStageWrites`, `main`'s behaviour until Ugo answers).
async function handBackClaimed(input: OwnerHandoverTransition, claim: Claim, reason: string, env: Env, commandSuffix = "") {
  if (!await ownerHandoverClaimIsCurrent(claim) || await relayPaused(requireDb())) return "superseded_or_paused";
  const ownerId = v2HubspotOwnerId(env);
  if (!ownerId) return "owner_unconfigured";
  const live = await openHandoverTicket(input, ownerId, env);
  if ("skipped" in live) return live.skipped;
  const onCase = await returnCaseTicketToTeam({ ticketId: input.ticketId, reason, commandKey: `${SAV_CASE_OWNER_RETURN_COMMAND}${input.ticketId}.${Date.parse(input.observedAt)}${commandSuffix}` });
  if (onCase === "returned" || onCase === "replayed") return `handed_back:${reason}`;
  if (onCase === "kept") return "case_preserved";
  const back = await handBackOwnerHandoverTicket(input, reason);
  return back.status === "human_wait" ? `handed_back:${back.reason}` : `handback_${back.status}`;
}

/** SAV-190: what this run changed on a case the team had (`reopenReturnedCaseForAgent`), to put back when the agent does not get it. */
type Run = { reopened?: CaseReopening };
const reattributionTaken = (status: string) => status === "relayed" || status === "awaiting_customer";

async function processOwnerHandover(input: OwnerHandoverTransition, claim: Claim, env: Env, options: Options): Promise<string> {
  const run: Run = {};
  let status: string;
  try {
    status = await takeOwnerHandover(input, claim, env, options, run);
  } catch (error) {
    if (run.reopened) await restoreReturnedCase(run.reopened, `owner-reattribution-undone.${randomUUID()}`);
    throw error;
  }
  if (run.reopened && !reattributionTaken(status)) await restoreReturnedCase(run.reopened, `owner-reattribution-undone.${randomUUID()}`);
  return status;
}

/** Model r5/r6: a read or relay that throws is a wait like any other (`read_failed`): never `failed`, and no minute is lost (nothing is counted). */
const orReadFailed = (step: () => Promise<string>) => step().catch(() => "read_failed");
const waitedCause = (status: string) => status.startsWith("handback_") ? status.slice("handback_".length) : status === "superseded_or_paused" ? "paused" : status;

/**
 * Model r6 (review Astra r5, points 3 and 4): a hand-back is done only when HubSpot confirms it: the hand-over stage queued for the ticket's case since the
 * assignment is `confirmed` (« Nouveau » read back; its note, if any, written before it in the same execution). Refused because a person took the
 * ticket: theirs. Not written yet (stages switched off, held, paused, failing): a person who took the ticket meanwhile keeps it; otherwise it keeps waiting.
 */
async function settleHandBack(input: OwnerHandoverTransition, reason: string, env: Env): Promise<string> {
  const [stage] = await requireDb().select({ state: savCaseEffectExecutions.state, reason: savCaseEffectExecutions.reason }).from(savCaseEffectExecutions)
    .innerJoin(savCases, eq(savCases.id, savCaseEffectExecutions.caseId))
    .where(and(eq(savCases.ticketId, input.ticketId), like(savCaseEffectExecutions.replyKey, "case-stage:%:handoff:%"), gte(savCaseEffectExecutions.createdAt, new Date(input.observedAt)),
      // r9: a stage of `main` cancelled before its re-evaluation is no answer.
      or(ne(savCaseEffectExecutions.state, "refused"), ne(savCaseEffectExecutions.reason, TICKET_STAGE_LEGACY_CANCELLED))))
    .orderBy(desc(savCaseEffectExecutions.createdAt)).limit(1);
  const requested = `${HANDED_BACK}${reason}`;
  if (stage?.state === "confirmed") return `handback_confirmed:${reason}`;
  if (stage?.state === "refused") return /OWNER_CHANGED/.test(stage.reason ?? "") ? "owner_changed" : /TICKET_CLOSED/.test(stage.reason ?? "") ? "ticket_closed" : "handoff_stage_refused";
  const ownerId = v2HubspotOwnerId(env);
  const ticket = ownerId ? await readSavOwnerHandoverTicket(input.ticketId).catch(() => null) : null;
  if (!ticket) return requested;
  if (ticket.archived) return "ticket_closed";
  return ticket.properties.hubspot_owner_id === ownerId ? requested : "owner_changed";
}

/**
 * One check of a claimed handover (model r6): the agent tries to take it; while it cannot, once the assignment's ACTIVE time (now − the assignment − the
 * pauses, computed: `owner-handover-active-time.ts`) reaches the hour, the ticket is handed back; a requested hand-back is only settled.
 */
async function checkOwnerHandover(input: OwnerHandoverTransition, claim: Claim, env: Env, options: Options, now: Date): Promise<string> {
  const cause = ownerHandoverWaitCause(claim.lastError);
  if (cause === OWNER_HANDOVER_LEGACY_CAUSE) {
    // Not decided yet (a read failed, paused, switched off): it stays a re-evaluation, never read again as an ordinary reassignment of a team case.
    const legacy = await reevaluateLegacyTeamCase(input, claim, env).catch(() => OWNER_HANDOVER_LEGACY_CAUSE);
    if (legacy) return ownerHandoverWaits(legacy) && !legacy.startsWith(HANDED_BACK) ? OWNER_HANDOVER_LEGACY_CAUSE : legacy;
  }
  if (cause?.startsWith("handed_back_")) return orReadFailed(() => settleHandBack(input, cause.slice("handed_back_".length), env)).then(status => status === "read_failed" ? `${HANDED_BACK}${cause.slice("handed_back_".length)}` : status);
  const status = await orReadFailed(() => processOwnerHandover(input, claim, env, options));
  if (!ownerHandoverWaits(status) || status.startsWith(HANDED_BACK)) return status;
  if (await ownerHandoverActiveMs(Date.parse(input.observedAt), now.getTime()) < OWNER_HANDOVER_MAX_WAIT_MS) return status;
  // `handBackClaimed` gives nothing back while paused (`superseded_or_paused`), switched off or without its right (`handback_*`): it waits, retried next check.
  return orReadFailed(() => handBackClaimed(input, claim, `waited_${waitedCause(status)}`, env));
}

/**
 * SAV-190 r9 (review Astra r8, stopping rule): the re-evaluation of an assignment `main` left unfinished (`adoptLegacyOwnerHandovers`). A case `main` gave
 * the team for it (born with the team, or handed over) is never trusted as queued: its hand-back stages from `main` that sent nothing are cancelled (no
 * HubSpot call) and the hand-back is planned again by the r8 rules (`handBackClaimed`: owner read again, same reason, note before « Nouveau », never the
 * priority). One already sent or confirmed since the assignment: only verified (`handed_back:<reason>`, settled on its confirmation), never twice. Null:
 * no such case, the ordinary check runs (owner read, active time since the assignment).
 */
async function reevaluateLegacyTeamCase(input: OwnerHandoverTransition, claim: Claim, env: Env): Promise<string | null> {
  const current = await readCaseByTicket(input.ticketId);
  if (!current || current.owner !== "human" || caseAwaitsV2Attribution(current)) return null;
  const reason = current.body.handoff?.reason ?? "legacy_team_case";
  const { engaged } = await cancelLegacyHandBackStages(current.caseId, current.threadIds, new Date(input.observedAt));
  if (engaged) return `${HANDED_BACK}${reason}`;
  // Its own command (`main`'s return, if any, is already on the case): a new hand-back version, so a new stage of this code, note first, no priority.
  return handBackClaimed(input, claim, reason, env, ".reevaluated");
}

async function takeOwnerHandover(input: OwnerHandoverTransition, claim: Claim, env: Env, options: Options, run: Run): Promise<string> {
  const db = requireDb(), ownerId = v2HubspotOwnerId(env);
  if (!ownerId) return "owner_unconfigured";
  if (await relayPaused(db)) return "paused";
  // SAV-190: the right is read before HubSpot, so a handover waiting for it costs no CRM read. An authority not configured (id or hash missing in
  // `execute`) or the execution switched off waits too, its attempts kept (review Astra 03/12, point 4).
  let config: ReturnType<typeof intakeExecutionConfig>;
  try { config = intakeExecutionConfig(env); } catch (error) {
    if (error instanceof Error && error.message === "SAV_INTAKE_EXECUTION_CONFIGURATION_REQUIRED") return "authority_missing";
    if (error instanceof Error && error.message === "SAV_INTAKE_EXECUTION_DISABLED") return "paused";
    throw error;
  }
  if (!config) return "authority_missing";
  // A revoked, expired or not yet renewed authority (a release changes the code revision) is a cause that passes, not a failed attempt.
  const policy = await readIntakeExecutionAuthority(config).then(read => read.policy, (error: unknown) => {
    if (error instanceof Error && /^SAV_INTAKE_EXECUTION_(?:PERMISSION_REVOKED|POLICY_EXPIRED)$/.test(error.message)) return null;
    throw error;
  });
  if (!policy) return "authority_missing";
  if (!policy.mutations.includes(SAV_V2_OWNER_HANDOVER_PERMISSION)) return "permission_missing";
  const live = await openHandoverTicket(input, ownerId, env);
  if ("skipped" in live) return live.skipped;
  const current = await readCaseByTicket(input.ticketId);
  // SAV-190 (Ugo 03/12): a case the team has (handed back, taken) may come back to the agent when a person assigns its ticket again (below).
  const returned = current && !caseAwaitsV2Attribution(current) ? current : null;
  if (returned && returned.owner !== "human") return "case_preserved";
  const scope = readSavV2QualificationScope(env);
  if (scope.mode === "closed") return "outside_scope";

  const handBack = (reason: string) => handBackClaimed(input, claim, reason, env);
  const linked = await linkedThreads(input.ticketId, current, db);
  // Several threads for one ticket, or (below) a thread tied to another ticket: the team sorts it out.
  if (!linked || linked.length > 1) return handBack("thread_ambiguous");
  if (!linked.length) {
    // A case without a mail thread is not given back to the agent (no first mail over a case the team has): its ticket goes back to the team.
    if (returned) return handBack("reattribution_no_thread");
    if (scope.mode === "qualification") return "outside_scope";
    if (!await ownerHandoverClaimIsCurrent(claim) || await relayPaused(db)) return "superseded_or_paused";
    const started = await startV2FromThreadlessTicket(input);
    // A mail on the ticket in HubSpot but no thread in contact@: nothing the agent can answer on, and no new thread over an existing exchange.
    if (started.status === "existing_thread") return handBack("thread_unreadable");
    // Model r5 (review Astra 04/12 r4, point 5): a ticket born with the team keeps its entry reason in the outcome (`handed_back_<reason>`).
    if (started.status === "human_wait") return `handed_back:${started.reason}`;
    // Review Astra r6 (point 3a): `SAV_V2_NEW_THREAD` switched off is a cause that passes, like `handback_off`: the assignment waits, tried again once on.
    return started.status === "off" ? "new_thread_off" : started.status;
  }

  const { thread, mailbox } = linked[0]!;
  if (thread.hubspotTicketId && thread.hubspotTicketId !== input.ticketId) return handBack("thread_ambiguous");
  if (!mailbox.active || mailbox.email !== MAILBOX || mailbox.id !== policy.mailboxId || !thread.gmailThreadId) return handBack("thread_unreadable");
  // A person paused the agent on this thread: their decision, not a pause that passes (SAV-190).
  if (thread.aiPaused) return "thread_paused";
  const source = await lastStoredInbound(thread.id, db);
  const gmail = await readThreadEnd(thread.gmailThreadId);
  if (!source || !gmail) return handBack("thread_unreadable");
  if (source.gmailId !== gmail.lastInboundId) throw Error("SAV_OWNER_HANDOVER_INBOUND_NOT_SYNCED");
  const awaitCustomer = gmail.teamLast || !await crmAllowsLinkedOwnerHandoverReply(input.ticketId, gmail.lastInboundAt);
  const deps = {
    ...v2EntryRelayDeps(env),
    readCreatedTicketOwner: async (ticketId: string) => {
      if (ticketId !== input.ticketId) return undefined;
      const fresh = await openHandoverTicket(input, ownerId, env);
      return "ticket" in fresh ? ownerId : null;
    },
    ownerHandover: {
      ticketId: input.ticketId, awaitCustomer,
      async assertFresh(tx: CaseTx) {
        const latest = await readCaseByTicket(input.ticketId, tx);
        const threads = await linkedThreads(input.ticketId, latest, tx);
        if (!await ownerHandoverClaimIsCurrent(claim, tx) || (latest && !caseAwaitsV2Attribution(latest))
          || threads?.length !== 1 || threads[0]!.thread.id !== thread.id || threads[0]!.thread.aiPaused
          || (await lastStoredInbound(thread.id, tx))?.id !== source.id) throw Error("SAV_OWNER_HANDOVER_CHANGED");
      },
    },
  };
  if (returned) {
    if (!await ownerHandoverClaimIsCurrent(claim) || await relayPaused(db)) return "superseded_or_paused";
    const reopen = await reopenReturnedCaseForAgent({ caseId: returned.caseId, ticketId: input.ticketId, commandKey: `owner-reattribution.${randomUUID()}` });
    // Refused (finance, cancellation, the limit of reattributions): the person's assignment is not kept in the agent's name (P1-2).
    if ("refused" in reopen) return reopen.refused === "not_returned" ? "case_preserved" : handBack(`reattribution_${reopen.refused.replace(/^reattribution_/, "")}`);
    run.reopened = reopen.reopened;
  }
  let relay = await recordCaseAfterConfirmedIntake(source.id, deps);
  // SAV-99 (Ugo 19/11): no V1 proof is required for a manual assignment. V1 never executed this mail: the agent reads it itself (`manualQualification`).
  if ("skipped" in relay && relay.skipped === "owner_handover_no_v1_execution") {
    const read = await manualQualification(source.id, input.ticketId, env);
    if ("handBack" in read) return handBack(read.handBack);
    relay = await relayOwnerHandoverMail(source.id, read.qualification, deps);
  }
  if ("skipped" in relay) {
    if (relay.skipped === "intake_not_confirmed") throw Error("SAV_OWNER_HANDOVER_INTAKE_NOT_CONFIRMED");
    if (relay.skipped === "owner_handover_ticket_mismatch") return handBack("thread_ambiguous");
    if (relay.skipped === "owner_handover_out_of_scope") return handBack("out_of_scope");
    return relay.skipped;
  }
  if (relay.owner !== "agent") return "case_preserved";
  if (awaitCustomer) return "awaiting_customer";
  if (await ownerHandoverClaimIsCurrent(claim) && !await relayPaused(db)) {
    // The reconcile pass has a shared budget. Let its ordinary case sweep continue the queued case.
    if (!options.catchUp) await continueCaseAfterCommit(relay.caseId, "relay", { env, immediateDeadlineMs: options.deadlineMs });
  }
  return "relayed";
}

export async function runSavOwnerHandover(input: OwnerHandoverTransition, options: Options) {
  const env = options.env ?? process.env, now = options.now ?? (() => new Date());
  if (!savV2OwnerHandoverEnabled(env)) return { status: "off" };
  const claim = await claimOwnerHandover(input, now());
  if (!claim) return { status: "not_due_or_claimed" };
  const checked = await checkOwnerHandover(input, claim, env, options, now());
  // A confirmed hand-back ends as `handed_back_<reason>`, the outcome every reader already knows.
  const status = checked.startsWith("handback_confirmed:") ? `${HANDED_BACK}${checked.slice("handback_confirmed:".length)}` : checked;
  const waits = !checked.startsWith("handback_confirmed:") && ownerHandoverWaits(checked);
  await finishOwnerHandover(claim, now(), status, waits);
  if (status === "read_failed") console.warn("sav_v2_owner_handover", { status });
  else console.info("sav_v2_owner_handover", { status, ...(waits ? { waits } : {}) });
  return { status };
}

export async function sweepDueOwnerHandovers(deadlineMs: number, env: Env = process.env, at: () => Date = () => new Date()) {
  const counts: Record<string, number> = {};
  if (!savV2OwnerHandoverEnabled(env)) return counts;
  // SAV-190 r9 (review Astra r8, stopping rule): every assignment `main` left unfinished is adopted once and evaluated from zero (one path, bounded by the
  // poll's floor), whatever it carries: no format of `main` is read for its meaning.
  const now = at();
  const adopted = await adoptLegacyOwnerHandovers(now, await ownerHandoverPollFloor(env, now));
  if (adopted) counts.adopted = adopted;
  for (const row of await listDueOwnerHandovers(now)) {
    if (Date.now() + 100_000 > deadlineMs) break;
    const { status } = await runSavOwnerHandover(ownerHandoverFromMarker(row), { env, deadlineMs, catchUp: true, now: at });
    counts[status] = (counts[status] ?? 0) + 1;
  }
  return counts;
}
