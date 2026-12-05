// Lot C (4/11, LOCAL, SYN): the proof of WHERE a pilot reply comes from, recomputed from the recorded decision, never from what a caller or a proposal claims.
// `CaseReplyProposal` carries no sources, so a page or a validation that read them from the proposal would show nothing, or anything. Here: the latest recorded decision of the
// case's latest input, under the approved scope still in force (B's stamp), with the reply text equal to what that decision wrote, and every source shown to the customer listed
// as `answer` at that exact version AND read as active at that version now. No proof, no validation: anything unread or unknown is a reason, never a default. Nothing is written.
// No production reader of the active versions and no real scope exist yet: both are injected ports; without them nothing is proven.
import "server-only";
import { isTerminalReply, smartCloseEnabled, terminalReplyInput } from "./case-terminal-reply";
import { j2ReminderText, readJ2ReminderText, readJ2Origin } from "./j2-auto-reminder";
import { savKnowledgeFreshness } from "../request-retrieval";
import { prepareCaseReplyText, reviewedReplyBody } from "./case-reply-outbound";
import { caseReplyQuestions, type CaseReplyProposal } from "./case-effects";
import { listCaseEvents } from "./case-store";
import type { KnowledgeRef } from "./case-types";
import { caseAccessScopeStamp, caseAccessSourceProblem, readCaseDecisionScopes, type CaseAccessScopeStamp } from "./investigation-access-scope";
import { caseDecisionDraft, caseReplyTriggerOf } from "./investigation-intent";
import { isSmartSupportStamp, smartSupportStampInForce } from "./smart-support-scope";
import { readCaseInvestigationProgress } from "./investigation-record";
import { latestInvestigationInput } from "./investigation-runner";
import { parseIncidentContext, revalidateIncidentContext } from "./investigation-incidents";
import type { IncidentReader } from "./investigation-incidents-contract";
import { unprovenFixClaim } from "@/lib/knowledge/temporary-incident-schema";
import { temporaryKnowledgePromise } from "./temporary-knowledge-promise";
import { readThreadlessReplyProvenance } from "./threadless-provenance";
import { CASE_REPLY_STUDIO_CORRECTION_BASIS } from "./case-reply-validation";

export const SAV_PILOT_PROVENANCE_REVISION = "sav-pilot-provenance-2026-11-04.v1";
export const SAV_PILOT_PROVENANCE_REASONS = [
  "scope_missing", "scope_invalid", "scope_unreadable", "scope_policy_mismatch", "decision_missing", "decision_unreadable", "decision_not_accepted", "decision_not_latest", "access_scope_unknown", "access_scope_changed",
  "reply_not_from_decision", "sources_missing", "access_source_out_of_scope", "access_source_version_out_of_scope", "access_source_orient_only", "access_scope_missing", "source_version_unknown", "source_retired", "source_unverified", "source_stale",
  "temporary_incident_unproven", "temporary_incident_claim_unproven",
] as const;
export type PilotProvenanceReason = typeof SAV_PILOT_PROVENANCE_REASONS[number];

/** The version a source has NOW: `active` is decided by the reader (published, indexed, language, audience, check date), never here. Null: this version is not known. */
export type PilotActiveSource = Readonly<{ active: boolean; title: string; content: string; verifiedAt: string | null }>;
export type PilotProvenanceDeps = Readonly<{
  /** The approved scope datum (B `investigation-access-scope.ts`). */
  accessScope: () => Promise<unknown>;
  currentPolicyRevision: () => Promise<string | null>;
  readActiveSource: (ref: KnowledgeRef) => Promise<PilotActiveSource | null>;
  readTemporaryIncidents?: IncidentReader;
  now: () => Date;
  env?: () => Record<string, string | undefined>;
}>;
export type PilotProvenanceSource = KnowledgeRef & Readonly<{ use: "answer"; title: string; content: string; verifiedAt: string; verification: "fresh" | "revalidation_due"; evaluatedAt: string }>;
export type PilotProvenance =
  | Readonly<{ status: "proven"; revision: typeof SAV_PILOT_PROVENANCE_REVISION; scope: CaseAccessScopeStamp; decision: Readonly<{ inputKey: string; decidedOn: number; contract: string }>; sources: readonly PilotProvenanceSource[] }>
  | Readonly<{ status: "unproven"; revision: typeof SAV_PILOT_PROVENANCE_REVISION; reasons: readonly PilotProvenanceReason[] }>;

const unproven = (...reasons: PilotProvenanceReason[]): PilotProvenance => ({ status: "unproven", revision: SAV_PILOT_PROVENANCE_REVISION, reasons });
/** The text the decision wrote, final: both languages are tried because a proposal does not name its own, and only an exact match counts. */
/** Only a full ISO date with its time zone is a date here: `Date.parse` alone would read "2010", or a local date, as one. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
// SAV-94: a proposal prepared before the layout pass (stored, not yet sent) is still the decided text, so both preparations are tried; nothing else is widened.
// The substance is what is compared: the decided text under either mention. WHICH mention may be sent is the persisted authorization basis' business (`case-reply-mode.ts`).
const sameFinalText = (decided: string, proposed: string, purpose: CaseReplyProposal["purpose"]) => (["fr", "en"] as const).some(language => (["manual_reviewed", "automated"] as const).some(mode => [true, false].some(layout => prepareCaseReplyText(decided, language, mode, purpose, { layout }) === proposed)));

export async function readPilotReplyProvenance(proposal: Pick<CaseReplyProposal, "caseId" | "triggerEventId" | "purpose" | "text">, deps: PilotProvenanceDeps,
  /** SAV-92: a text an administrator corrected in the Studio (persisted correction basis only). It skips the text comparison, nothing else: the latest decision,
   * its trigger and purpose, the scope, every source and every incident are still proven, and the incident claims are read on the corrected text too. */
  options: Readonly<{ humanCorrection?: boolean; reminderInputKey?: string }> = {}): Promise<PilotProvenance> {
  if (proposal.purpose === "reminder") {
    const env = deps.env?.() ?? process.env;
    if (env.SAV_V2_J2_CONTEXTUAL !== "on") {
      // OFF: main's path exactly, including rejection before any origin read.
      if (proposal.text !== await readJ2ReminderText(proposal.caseId, proposal.triggerEventId, env)) return unproven("reply_not_from_decision");
      const origin = await readJ2Origin(proposal.caseId, proposal.triggerEventId, await deps.currentPolicyRevision(), deps.now());
      const reminderInputKey = origin?.questions?.[0]?.id.replace(/:q1$/, "");
      return origin ? readPilotReplyProvenance(origin, deps, reminderInputKey ? { reminderInputKey } : {}) : unproven("decision_not_latest");
    }
    const origin = await readJ2Origin(proposal.caseId, proposal.triggerEventId, await deps.currentPolicyRevision(), deps.now(), env);
    if (!origin) return unproven("decision_not_latest");
    if (proposal.text !== j2ReminderText(origin, env)) return unproven("reply_not_from_decision");
    const smartClose = smartCloseEnabled(env);
    const originalQuestion = smartClose ? caseReplyQuestions(origin)[0] : origin.questions?.[0];
    const originalInput = smartClose && !originalQuestion
      ? (await listCaseEvents(origin.caseId)).find(event => caseReplyTriggerOf([event], `in:${event.id}`) === origin.triggerEventId)
      : undefined;
    const reminderInputKey = originalQuestion?.id.replace(/:q1$/, "") ?? (originalInput ? `in:${originalInput.id}` : undefined);
    return readPilotReplyProvenance(origin, deps, reminderInputKey ? { reminderInputKey } : {});
  }
  const policyRevision = await deps.currentPolicyRevision();
  const events = await listCaseEvents(proposal.caseId), inputKey = options.reminderInputKey ?? terminalReplyInput(events, latestInvestigationInput(events), deps.env?.() ?? {});
  const read = inputKey ? readCaseInvestigationProgress(events, inputKey) : null;
  // Treatment blocks (11/11): the scope in force of the block the decision was taken under (Access when its stamp names none).
  // SAV-92 (multi-block): every block the decision was taken under, read now.
  // SAV-123 (N8): a smart decision has no list of sources to read; its stamp is in force only while the smart entry is on, and each source shown is still
  // proven active and fresh below.
  const smart = read?.state === "found" && isSmartSupportStamp(read.record.decision?.accessScope);
  const scope = smart ? null : await readCaseDecisionScopes(deps.accessScope, policyRevision, read?.state === "found" ? read.record.decision : undefined);
  if (scope && !scope.ok) return unproven(scope.problem);
  if (!inputKey || !read) return unproven("decision_missing");
  if (read.state === "none") return unproven("decision_missing");
  if (read.state !== "found") return unproven("decision_unreadable");
  const stamp = scope ? caseAccessScopeStamp(scope.scope) : smartSupportStampInForce(deps.env?.() ?? process.env);
  if (!stamp) return unproven("access_scope_unknown");
  const draft = caseDecisionDraft(proposal.caseId, read.record, events, { accessScope: stamp, ...(scope?.blocks ? { blockScopes: scope.blocks.map(caseAccessScopeStamp) } : {}) }, deps.env?.() ?? {});
  if (!draft) return unproven("decision_not_accepted");
  if (draft.replyLimit === "access_scope_unknown" || draft.replyLimit === "access_scope_changed") return unproven(draft.replyLimit);
  if (!draft.reply) return unproven("reply_not_from_decision");
  // A decision about an older input does not answer the latest one; another text or purpose is not this decision's reply.
  if (draft.triggerEventId !== proposal.triggerEventId) return unproven("decision_not_latest");
  if (draft.reply.purpose !== proposal.purpose || (!options.humanCorrection && ((draft.reviewedBlockReply || draft.smartAutonomy?.reviewedTextHash) ? reviewedReplyBody(proposal.text) !== draft.reply.text : !sameFinalText(draft.reply.text, proposal.text, draft.reply.purpose)))) return unproven("reply_not_from_decision");
  const rawIncidents = read.record.decision?.temporaryIncidents;
  if (rawIncidents !== undefined) {
    const incidents = parseIncidentContext(rawIncidents);
    if (!incidents) return unproven("temporary_incident_unproven");
    if (!await revalidateIncidentContext(incidents, deps.readTemporaryIncidents, deps.now())) return unproven("temporary_incident_unproven");
    if (incidents.entries.length) {
      if (incidents.entries.some(entry => unprovenFixClaim(draft.reply!.text, entry.fixLevel) || (options.humanCorrection === true && unprovenFixClaim(proposal.text, entry.fixLevel)))) return unproven("temporary_incident_claim_unproven");
      if (incidents.entries.some(entry => entry.priority)
        && (temporaryKnowledgePromise(draft.reply.text) || (options.humanCorrection === true && temporaryKnowledgePromise(proposal.text)))) return unproven("temporary_incident_claim_unproven");
    }
  }
  // The type decides, never an empty list: only a real question may rest on no source; an answer must show what supports it.
  const source = read.record.decision?.validation.outcome === "accepted" ? read.record.decision.validation.decision.smartAutonomy?.source : undefined;
  const provenAutonomy = deps.env?.().SAV_V2_SMART_AUTONOMY === "on" && smart && Boolean(source) && !options.humanCorrection;
  if (!draft.shownSources.length && !provenAutonomy && proposal.purpose !== "question" && !isTerminalReply(proposal.purpose)) return unproven("sources_missing");
  const reasons = new Set<PilotProvenanceReason>(), sources: PilotProvenanceSource[] = [];
  for (const ref of draft.shownSources) {
    // SAV-92 (multi-block): a source shown is proven when one of the decision's block scopes lists it as `answer` at this version (the validator already
    // tied it to a request of that very block).
    const problems = scope ? (scope.blocks ?? [scope.scope]).map(one => caseAccessSourceProblem(one, ref)) : [null];
    const problem = problems.every(Boolean) ? problems[0]! : null;
    if (problem) { reasons.add(problem); continue; }
    let active: PilotActiveSource | null;
    try { active = await deps.readActiveSource(ref); } catch { active = null; }
    if (!active) { reasons.add("source_version_unknown"); continue; }
    if (!active.active) { reasons.add("source_retired"); continue; }
    // The existing policy (`savKnowledgeFreshness`) judges the date actually read; no other delay exists here. Anything else than a full ISO date is unverified.
    const now = deps.now(), freshness = active.verifiedAt !== null && ISO_INSTANT.test(active.verifiedAt) ? savKnowledgeFreshness(active.verifiedAt, now) : "unverified";
    if (freshness === "unverified") { reasons.add("source_unverified"); continue; }
    if (freshness === "stale") { reasons.add("source_stale"); continue; }
    sources.push({ ...ref, use: "answer", title: active.title, content: active.content, verifiedAt: active.verifiedAt!, verification: freshness, evaluatedAt: now.toISOString() });
  }
  if (reasons.size) return unproven(...reasons);
  return { status: "proven", revision: SAV_PILOT_PROVENANCE_REVISION, scope: stamp, decision: { inputKey: draft.inputKey, decidedOn: draft.decidedOn, contract: draft.decisionContract }, sources };
}

/** The port of C's store and driver: a refusal code with its reasons, or null when the provenance is proven. A reader that throws is no proof. */
export function pilotProvenanceGate(deps: PilotProvenanceDeps) {
  return async (proposal: CaseReplyProposal, context?: Readonly<{ basis?: string | null }>): Promise<string | null> => {
    try {
      const humanCorrection = context?.basis === CASE_REPLY_STUDIO_CORRECTION_BASIS;
      if (proposal.ticketSource) return await readThreadlessReplyProvenance(proposal, deps.env?.() ?? process.env, humanCorrection, deps);
      const read = await readPilotReplyProvenance(proposal, deps, { humanCorrection });
      return read.status === "proven" ? null : [...read.reasons].sort().join(",");
    } catch { return "decision_unreadable"; }
  };
}
