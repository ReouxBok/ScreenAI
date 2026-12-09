// SAV-223 (Ugo 09/12): a HubSpot ticket owned by Setup (the Agent SAV's owner) is either being handled by the agent right now, or waiting for the customer after
// a real reply of the agent. Otherwise it goes back to the team: stage « Nouveau », NO owner, and one note with the real reason. Never « En attente de nous ».
// Ugo (09/12, second decision): the fix lives in the dossier's own flow. Each exit RECORDS a release request in its own transaction (`setup-release-request.ts`):
// « Traité hors Studio » / « Autres » / « À valider » (external completion), a historical mail, a V2 hand-over whose stage will never be written (attribution pending,
// qualification refusal) or was not written after one hour. The reconcile pass (every 5 min) carries the requests out (`drainSetupReleaseRequests`). The HubSpot
// search runs ONCE A DAY and only REPORTS (open, Setup, no active dossier for 30 min) in the daily V2 report: it never writes.
// This file is the PURE part: the setting, the facts, the decisions and the fixed note texts. No clock, no I/O.
import { z } from "zod";
import { SAV_HUBSPOT_SUPPORT } from "../hubspot-mapping";
import { SAV_CASE_ADMISSION_REASON_LABELS, SAV_CASE_AWAITING_V2_ATTRIBUTION, type CaseAdmissionReason, type CaseOwner, type CasePhase } from "./case-types";

type Env = Readonly<Record<string, string | undefined>>;
export type SetupReleaseMode = "off" | "observe" | "on";

/**
 * `SAV_V2_SETUP_RELEASE`: `observe` records the requests, logs what WOULD be released (never a HubSpot write) and runs the daily check; `on` also releases.
 * Absent or any other value: off, nothing recorded, not one call. Production only, like the owner handover poll: a preview never touches HubSpot through it.
 */
export function setupReleaseMode(env: Env = process.env): SetupReleaseMode {
  if (env.VERCEL_ENV !== "production") return "off";
  return env.SAV_V2_SETUP_RELEASE === "on" ? "on" : env.SAV_V2_SETUP_RELEASE === "observe" ? "observe" : "off";
}

/** Nothing moved on the ticket nor on its dossier for this long: the automation has let go (Ugo: « 0 ticket Nouveau / Setup de plus de 30 min »). */
export const SETUP_RELEASE_QUIET_MS = 30 * 60_000;
/** A hand-over decided, an admission waiting for its attribution, a V1 relay without its V2 case: their own writers get one hour first (exit 3 of the ticket). */
export const SETUP_RELEASE_HANDOFF_MS = 60 * 60_000;
/** « En attente de contact » after a reply: the agent's follow-up (J2) and closure own the ticket. Only a ticket left there this long with no active case moves. */
export const SETUP_RELEASE_WAITING_CUSTOMER_MS = 7 * 86_400_000;

/** The open stages of the Support pipeline. A closed ticket is never touched. */
export const SETUP_RELEASE_OPEN_STAGES: readonly string[] = [SAV_HUBSPOT_SUPPORT.stages.new, SAV_HUBSPOT_SUPPORT.stages.awaitingContact, SAV_HUBSPOT_SUPPORT.stages.awaitingTeam];

/** The way out of the V1 dossier that ended the automation, read on every linked mail thread. */
export type IntakeExit = "historical" | "handled_externally" | "human_other" | "human_review" | "intake_refused" | "routed" | "sensitive_team";
export type SetupReleaseFacts = Readonly<{
  ticketId: string;
  stage: string;
  /** HubSpot's `hs_lastmodifieddate`, epoch ms. */
  ticketModifiedMs: number;
  /** A person assigned the ticket to Setup and the owner handover has not finished with it yet. */
  ownerHandoverPending: boolean;
  /** An effect already sent or uncertain (V1 or V2) on this ticket: only its own verification may go on. */
  effectEngaged: boolean;
  case: null | Readonly<{ owner: CaseOwner; phase: CasePhase; updatedAtMs: number; handoffReason: string | null }>;
  intake: Readonly<{
    threads: number;
    /** Set when EVERY linked thread left the automation (the first exit found names the motive). */
    exit: IntakeExit | null;
    /** A linked thread is still analysed, executed, waiting or held: the agent de tri still has it. */
    active: boolean;
    /** A linked thread the agent de tri finished and relayed to the Agent SAV (its V2 case may not exist yet). */
    relayed?: boolean;
    lastActivityMs: number | null;
  }>;
}>;

export type SetupReleaseSkip = "owner_handover_pending" | "effect_engaged" | "recent_activity" | "case_held" | "case_active" | "handoff_recent"
  | "intake_active" | "relay_recent" | "unlinked" | "awaiting_customer_window";
export type SetupReleaseMotive = `intake_${IntakeExit}` | "no_v2_case" | "attribution_pending" | `admission_${CaseAdmissionReason}` | "handoff_not_written"
  | "human_took_over" | "case_finished" | "case_blocked";
export type SetupReleaseDecision = Readonly<{ release: true; motive: SetupReleaseMotive }> | Readonly<{ release: false; reason: SetupReleaseSkip }>;

/** The motive of a V2 hand-over the ticket stage will not carry out: attribution never confirmed, an admission refusal, or a stage not written. */
export function caseHandoffMotive(handoffReason: string | null): SetupReleaseMotive {
  if (handoffReason === SAV_CASE_AWAITING_V2_ATTRIBUTION) return "attribution_pending";
  const reason = admissionReason(handoffReason);
  return reason && reason !== "admitted" && reason !== "admitted_smart_mixed" ? `admission_${reason}` : "handoff_not_written";
}

const ACTIVE_AGENT_PHASES: readonly CasePhase[] = ["queued", "acting", "awaiting_customer", "deferred_budget", "technical_wait", "reconciling"];
const FINISHED_AGENT_PHASES: readonly CasePhase[] = ["closed_no_reply", "resolved"];
const skip = (reason: SetupReleaseSkip): SetupReleaseDecision => ({ release: false, reason });
const release = (motive: SetupReleaseMotive): SetupReleaseDecision => ({ release: true, motive });
const admissionReason = (value: string | null): CaseAdmissionReason | null =>
  value && Object.hasOwn(SAV_CASE_ADMISSION_REASON_LABELS, value) ? value as CaseAdmissionReason : null;

/** Whether the motive belongs to the case or to the dossier, before the « awaiting customer » window is applied. */
function motiveFor(facts: SetupReleaseFacts, quietMs: number): SetupReleaseDecision {
  const current = facts.case;
  if (current) {
    if (current.owner === "system_hold") return skip("case_held");
    if (current.owner === "agent") {
      if (ACTIVE_AGENT_PHASES.includes(current.phase)) return skip("case_active");
      return release(FINISHED_AGENT_PHASES.includes(current.phase) ? "case_finished" : "case_blocked");
    }
    if (current.phase === "human_owned") return release("human_took_over");
    if (quietMs < SETUP_RELEASE_HANDOFF_MS) return skip("handoff_recent");
    return release(caseHandoffMotive(current.handoffReason));
  }
  if (!facts.intake.threads) return skip("unlinked");
  if (facts.intake.exit) return release(`intake_${facts.intake.exit}`);
  if (facts.intake.active) return skip("intake_active");
  return quietMs < SETUP_RELEASE_HANDOFF_MS ? skip("relay_recent") : release("no_v2_case");
}

/**
 * The one rule (SAV-223). Never a ticket a person is giving the agent, never during an effect already sent, never before 30 quiet minutes; a case of the agent
 * still at work or held keeps the ticket; a ticket with nothing local is never touched (counted). « En attente de contact » moves only after the follow-up window.
 */
export function decideSetupRelease(facts: SetupReleaseFacts, nowMs: number): SetupReleaseDecision {
  if (facts.ownerHandoverPending) return skip("owner_handover_pending");
  if (facts.effectEngaged) return skip("effect_engaged");
  const lastActivity = Math.max(facts.ticketModifiedMs, facts.case?.updatedAtMs ?? 0, facts.intake.lastActivityMs ?? 0);
  const quietMs = nowMs - lastActivity;
  if (quietMs < SETUP_RELEASE_QUIET_MS) return skip("recent_activity");
  const decision = motiveFor(facts, quietMs);
  if (decision.release && facts.stage === SAV_HUBSPOT_SUPPORT.stages.awaitingContact && quietMs < SETUP_RELEASE_WAITING_CUSTOMER_MS) return skip("awaiting_customer_window");
  return decision;
}

/**
 * A request recorded by an exit, at the moment it is carried out. No quiet window (the exit is explicit), only the safety guards: `wait` keeps the request for a
 * later pass, `drop` ends it because the automation has the dossier again (a later exit records a new request).
 */
export type RequestedReleaseDecision = Readonly<{ release: true }> | Readonly<{ release: false; reason: SetupReleaseSkip; drop: boolean }>;
export function decideRequestedRelease(facts: SetupReleaseFacts, nowMs: number): RequestedReleaseDecision {
  const wait = (reason: SetupReleaseSkip) => ({ release: false as const, reason, drop: false });
  const drop = (reason: SetupReleaseSkip) => ({ release: false as const, reason, drop: true });
  if (facts.ownerHandoverPending) return wait("owner_handover_pending");
  if (facts.effectEngaged) return wait("effect_engaged");
  const current = facts.case;
  if (current?.owner === "system_hold") return wait("case_held");
  if (current?.owner === "agent" && ACTIVE_AGENT_PHASES.includes(current.phase)) return drop("case_active");
  // The attribution may still come: one hour from the case's last change, as for the daily check.
  if (current?.owner === "human" && current.handoffReason === SAV_CASE_AWAITING_V2_ATTRIBUTION && nowMs - current.updatedAtMs < SETUP_RELEASE_HANDOFF_MS) return wait("handoff_recent");
  if (!current && facts.intake.active) return drop("intake_active");
  // A relay of the agent de tri whose V2 case is not created yet: one hour, as for the daily check.
  if (!current && facts.intake.relayed && nowMs - (facts.intake.lastActivityMs ?? 0) < SETUP_RELEASE_HANDOFF_MS) return wait("relay_recent");
  return { release: true };
}

const INTAKE_MOTIVES: Record<IntakeExit, string> = {
  historical: "le dossier a été classé « Historique — hors automatisation »",
  handled_externally: "le dossier a été classé « Traité hors Studio »",
  human_other: "le dossier a été classé « Autres » par l’équipe",
  human_review: "la décision sur ce dossier a été confiée à l’équipe",
  intake_refused: "l’Agent de tri a arrêté le traitement de ce dossier",
  routed: "l’Agent de tri a transféré ou archivé ce mail",
  sensitive_team: "dossier sensible : la décision revient à l’équipe",
};
const CASE_MOTIVES: Record<Exclude<SetupReleaseMotive, `intake_${string}` | `admission_${string}`>, string> = {
  no_v2_case: "l’Agent de tri a transmis le dossier, mais l’Agent SAV ne l’a pas pris en charge",
  attribution_pending: "la prise en charge par l’Agent SAV n’a jamais été confirmée",
  handoff_not_written: "le transfert à l’équipe a été décidé, mais le statut du ticket n’avait pas été mis à jour",
  human_took_over: "une personne a repris le dossier dans le Studio",
  case_finished: "le dossier de l’Agent SAV est terminé, mais le ticket était resté ouvert",
  case_blocked: "le dossier de l’Agent SAV est bloqué et demande une vérification",
};

/** The note's motive, fixed words only (never a customer text, a model text or an identifier). */
export function setupReleaseMotiveText(motive: SetupReleaseMotive): string {
  if (motive.startsWith("intake_")) return INTAKE_MOTIVES[motive.slice("intake_".length) as IntakeExit];
  if (motive.startsWith("admission_")) {
    const label = SAV_CASE_ADMISSION_REASON_LABELS[motive.slice("admission_".length) as CaseAdmissionReason];
    return `l’Agent SAV n’a pas pris le dossier (${label.replace(/\.$/u, "")})`;
  }
  return CASE_MOTIVES[motive as keyof typeof CASE_MOTIVES];
}

export function setupReleaseNoteText(motive: SetupReleaseMotive): string {
  return `Ticket rendu à l’équipe par l’Agent SAV (propriétaire Setup retiré, statut « Nouveau »). Motif : ${setupReleaseMotiveText(motive)}. `
    + "Aucun traitement automatique n’est en cours sur ce ticket.";
}

/** The sweep's own row in `sav.sync_state`: its page cursor, HubSpot's due time after a 429, and the last pass's summary (codes and ticket ids only). */
export const SETUP_RELEASE_STATE_KEY = "sav-v2-setup-release.v1";
const stateSchema = z.object({
  v: z.literal(1), after: z.string().optional(), retryAt: z.number().int().optional(),
  last: z.object({
    at: z.string(), mode: z.enum(["observe", "on"]), status: z.string(), found: z.number().int(), released: z.number().int(),
    /** Open, owned by Setup, no active dossier for 30 min, and still so after the pass (would be released, or its release failed). */
    stale: z.array(z.object({ ticketId: z.string(), motive: z.string() })), skipped: z.record(z.string(), z.number().int()),
  }).optional(),
}).strict();
export type SetupReleaseState = z.infer<typeof stateSchema>;
export type SetupReleaseLastPass = NonNullable<SetupReleaseState["last"]>;
export function parseSetupReleaseState(cursor: string | null | undefined): SetupReleaseState {
  try { return cursor ? stateSchema.parse(JSON.parse(cursor)) : { v: 1 }; } catch { return { v: 1 }; }
}
