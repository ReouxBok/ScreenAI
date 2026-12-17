import { SAV_INTAKE_BUDGET_BOUNDS, SAV_INTAKE_OPERATIONAL_PROFILE, intakeOperationalTermValid } from "./budget-profile";
import { createHash } from "node:crypto";
import { z } from "zod";
import { SAV_INTAKE_MODEL_REVISION } from "./model-readers";
import { SAV_INTAKE_READERS_REVISION } from "./hubspot-readers";
import { SAV_MESSAGE_CONTEXT_REVISION } from "../message-context";
import type { EnginePolicy, IntakePlan } from "./engine-types";
import { intakeReadRecoveryPolicySchema } from "./read-recovery";
import { SAV_ATTACHMENT_PDF_REVISION } from "../attachment-contract";
import { SAV_INTAKE_NOISE_FILTER_REVISION, savIntakeNoiseFilterMode } from "./noise-filter";
import { savAckClosureEnabled } from "./ack-closure-rules";
import { SAV_ACK_CLOSURE_REVISION } from "./ack-closure-guidelines";
import { SAV_INTAKE_ROUTING_REVISION, savIntakeRoutingMode } from "./routing-rules";
import { SAV_INTAKE_BOUNDED_CONVERSATION_REVISION, SAV_INTAKE_CITATION_REPAIR_REVISION, savIntakeSafeArchiveRevision, savIntakeBoundedConversationEnabled,
  savIntakeCitationRepairEnabled, savIntakeSafeArchiveEnabled, savIntakeThreadAlwaysLinkEnabled, savIntakeZeroToValidateEnabled,
  savIntakeInternalForwardOrigin, SAV_INTAKE_INTERNAL_FORWARD_REVISION, savIntakeOneOpenTicketEnabled, SAV_INTAKE_ONE_OPEN_TICKET_REVISION } from "./to-validate-rules";

export const SAV_INTAKE_RUNTIME_REVISION = "sav-intake-runtime-2026-10-21.v1";
export const intakeRuntimeHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const resource = z.object({ resourceId: z.string().min(1).max(200), revisionId: z.string().min(1).max(200), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const policySchema = z.object({
  relationRevision: z.string().min(1).max(200),
  admittedRelations: z.array(z.object({ typeId: z.number().int().nonnegative(), category: z.enum(["HUBSPOT_DEFINED", "USER_DEFINED"]) }).strict()).max(20),
  resources: z.object({ identification: resource.optional(), registrationNotFound: resource.optional(),
    multiTicketWarning: resource.extend({ text: z.string().min(1).max(4000) }).optional(),
    partnership: resource.optional(), commercial: resource.optional(), investor: resource.optional() }).strict(),
}).strict();
export const savIntakeRuntimePins = z.object({ mailboxId: z.uuid(), createdAfter: z.iso.datetime(), receivedAfter: z.iso.datetime(), expiresAt: z.iso.datetime(), codeRevision: z.string().regex(/^[a-f0-9]{40}$/),
  resourcesHash: z.string().regex(/^[a-f0-9]{64}$/), policyHash: z.string().regex(/^[a-f0-9]{64}$/), maxNanoUsd: z.number().int().min(1).max(SAV_INTAKE_BUDGET_BOUNDS.operational.maxNanoUsd), maxCalls: z.number().int().min(1).max(SAV_INTAKE_BUDGET_BOUNDS.operational.maxCalls),
  readRecovery: intakeReadRecoveryPolicySchema.optional(),
  budgetProfile: z.literal(SAV_INTAKE_OPERATIONAL_PROFILE).optional(), maxRollingNanoUsd: z.number().int().min(1).max(SAV_INTAKE_BUDGET_BOUNDS.operational.maxRollingNanoUsd).optional() }).strict().refine(p =>
    p.budgetProfile === SAV_INTAKE_OPERATIONAL_PROFILE ? p.maxRollingNanoUsd !== undefined
      : p.maxCalls <= SAV_INTAKE_BUDGET_BOUNDS.qualification.maxCalls && p.maxNanoUsd <= SAV_INTAKE_BUDGET_BOUNDS.qualification.maxNanoUsd && p.maxRollingNanoUsd === undefined);
export type IntakeRuntimeConfig = z.infer<typeof savIntakeRuntimePins> & { mode: "observe"; policy: EnginePolicy; configHash: string; model: "gemini-3.6-flash";
  /** Reader pipeline for NEW runs only; frozen in each run at creation and deliberately outside configHash. */
  pipeline?: SavIntakePipeline;
  /** SAV-43: PDF attachments read by the visual call. Off by default and inside configHash. */
  pdfReading?: boolean;
  /** SAV-92: automatic-mail filter before the model. Absent = off. "observe" changes no behaviour and stays outside
   * configHash; "on" routes to Autre and is inside configHash (a new launch configuration, like PDF reading). */
  noiseFilter?: "observe" | "on";
  /** V1 routing (23/11): absent = off. shadow records the decision only; live also forwards/archives through `routing-store.ts`. Both change the
   * understanding prompt (the routing guideline), so both are inside configHash; off keeps the previous hash. */
  routing?: "shadow" | "live";
  /** SAV-195: present only when SAV_INTAKE_RELEASE_BINDING=on (outside configHash); then `routingKey` is set too. */
  releaseBinding?: { routingKey: string } };
export const SAV_INTAKE_PIPELINES = ["current", "simple"] as const;
export type SavIntakePipeline = typeof SAV_INTAKE_PIPELINES[number];
/** Absent means the current multi-call readers; any other value is a configuration error, never a silent default. */
export function savIntakePipeline(env: Record<string, string | undefined>): SavIntakePipeline {
  const value = env.SAV_INTAKE_PIPELINE ?? "current";
  if (!(SAV_INTAKE_PIPELINES as readonly string[]).includes(value)) throw Error("SAV_INTAKE_RUNTIME_CONFIGURATION_REQUIRED");
  return value as SavIntakePipeline;
}
/** Absent or "off" keeps PDFs unread; only "on" enables them. Anything else is a configuration error. */
export function savIntakePdfReading(env: Record<string, string | undefined>) {
  const value = env.SAV_INTAKE_PDF_READING ?? "off";
  if (value !== "on" && value !== "off") throw Error("SAV_INTAKE_RUNTIME_CONFIGURATION_REQUIRED");
  return value === "on";
}
/** Pure, explicit binding used also to verify a previous deployment receipt.
 * A historical hash never grants permission to run a model under a new build. */
export function intakeRuntimeConfigurationHash(p: z.infer<typeof savIntakeRuntimePins>, env: Record<string, string | undefined>, prompts = SAV_INTAKE_MODEL_REVISION,
  safeArchive = savIntakeSafeArchiveRevision(env)) {
  return intakeRuntimeHash(intakeRuntimeConfigurationParts(p, env, prompts, safeArchive));
}
/** SAV-195: what the configuration hash covers that is NOT routing: the code (revisions), the authority and budget pins
 * (renewed at every release) and the access keys (decision 5). Everything else, including any part added later, is routing. */
const SAV_INTAKE_NON_ROUTING_PARTS = new Set(["codeRevision", "expiresAt", "createdAfter", "receivedAfter", "maxNanoUsd", "maxCalls", "readRecovery",
  "budgetProfile", "maxRollingNanoUsd", "revision", "prompts", "readers", "context", "accessBinding"]);
/** SAV-195: the settings that can change where a mail goes but are absent from the historical configuration hash (Astra r1:
 * SAV_INTAKE_IDENTIFY_AND_ROUTE turns a ticket into an identification email). Every « Agent de tri » setting of get_sav_flags,
 * except the three that only carry or observe work (release binding, event dispatch, ticket safety net), plus the two read
 * by the engine outside the catalogue. Their raw value counts: any change, even to an equivalent value, means a new decision.
 * A test fails when the catalogue gains a setting that is in neither list. */
export const SAV_INTAKE_ROUTING_SETTINGS = ["SAV_INTAKE_SAFE_ARCHIVE", "SAV_INTAKE_THREAD_ACK", "SAV_INTAKE_SUPPORT_DEFAULT",
  "SAV_INTAKE_THREAD_TICKET_LINK", "SAV_INTAKE_TICKET_DECIDE", "SAV_INTAKE_CITATION_REPAIR", "SAV_INTAKE_BOUNDED_CONVERSATION",
  "SAV_INTAKE_BODYLESS_HISTORY", "SAV_INTAKE_ROUTING_MODE", "SAV_ACK_CLOSE", "SAV_INTAKE_ORIGINAL_REQUEST_TICKET", "SAV_INTAKE_NOISE_FILTER",
  "SAV_INTAKE_PDF_READING", "SAV_INTAKE_PIPELINE", "SAV_INTAKE_EXECUTION_MODE", "SAV_INTAKE_GMAIL_MARK_READ", "SAV_INTAKE_THREAD_ALWAYS_LINK",
  "SAV_INTAKE_ZERO_TO_VALIDATE", "SAV_INTAKE_EMAIL_VERIFY_RECEIPT", "SAV_INTAKE_IDENTIFY_AND_ROUTE", "SAV_INTAKE_AUTO_REPLY_STRICT"];
/** SAV-222: `SAV_INTAKE_NOISE_ARCHIVE_ZERO` is listed here so that off and observe keep main's key exactly (a new name in the routing settings would
 * move every key, even unset); its « on » moves the key through the `routingSafeArchive` part (wording v2) when the routing and the safe archive are on. */
/** SAV-235: `SAV_INTAKE_INTERNAL_FORWARD_ORIGIN` likewise; its « on » moves the key through the `internalForwardOrigin` part. */
/** SAV-239: `SAV_INTAKE_ONE_OPEN_TICKET` likewise; its « on » moves the key through the `oneOpenTicket` part. */
/** SAV-242: `SAV_INTAKE_NO_SILENT_END` is a safety net like SAV_INTAKE_TICKET_SAFETY_NET: it only replaces a dead end, never a concluded decision, and
 * moves neither the key nor the hash (its activation must reach the blocked stock without re-analysing every open dossier). */
export const SAV_INTAKE_NON_ROUTING_SETTINGS = ["SAV_INTAKE_RELEASE_BINDING", "SAV_INTAKE_EVENT_DISPATCH", "SAV_INTAKE_TICKET_SAFETY_NET", "SAV_INTAKE_NOISE_ARCHIVE_ZERO",
  "SAV_INTAKE_INTERNAL_FORWARD_ORIGIN", "SAV_INTAKE_ONE_OPEN_TICKET", "SAV_INTAKE_NO_SILENT_END"];
/** SAV-195 routing key: the configuration hash's own parts minus the non-routing ones (so the two can never drift), plus the
 * routing settings above. Equal keys mean the same mailbox, rules, approved resources, model and routing settings: only the
 * code, the authority or a key changed. */
export function intakeRuntimeRoutingKey(p: z.infer<typeof savIntakeRuntimePins>, env: Record<string, string | undefined>) {
  const parts = intakeRuntimeConfigurationParts(p, env);
  return intakeRuntimeHash({ routingKey: "sav-intake-routing-key.v2", model: env.SAV_AI_MODEL ?? null,
    parts: Object.fromEntries(Object.entries(parts).filter(([name]) => !SAV_INTAKE_NON_ROUTING_PARTS.has(name))),
    settings: Object.fromEntries(SAV_INTAKE_ROUTING_SETTINGS.map(name => [name, env[name] ?? null])) });
}
function intakeRuntimeConfigurationParts(p: z.infer<typeof savIntakeRuntimePins>, env: Record<string, string | undefined>, prompts = SAV_INTAKE_MODEL_REVISION,
  safeArchive = savIntakeSafeArchiveRevision(env)) {
  p = savIntakeRuntimePins.parse(p);
  return ({ ...p, revision: SAV_INTAKE_RUNTIME_REVISION, prompts, readers: SAV_INTAKE_READERS_REVISION, context: SAV_MESSAGE_CONTEXT_REVISION,
    otherRulesHash: intakeRuntimeHash(env.SAV_OTHER_OBSERVATION_RULES_JSON ?? null),
    otherRoutingHash: intakeRuntimeHash(env.SAV_INTAKE_OTHER_RULES_JSON ?? null),
    ...(env.SAV_INTAKE_CRM_ACK_TEMPLATES_JSON ? {crmAcknowledgementsHash:intakeRuntimeHash(env.SAV_INTAKE_CRM_ACK_TEMPLATES_JSON)} : {}),
    // Switching PDF reading on or off is a new launch configuration; off keeps the previous hash.
    ...(savIntakePdfReading(env) ? { pdfReading: SAV_ATTACHMENT_PDF_REVISION } : {}),
    // Only routing changes the launch: off and observe keep the previous hash.
    ...(savIntakeNoiseFilterMode(env) === "on" ? { noiseFilter: SAV_INTAKE_NOISE_FILTER_REVISION } : {}),
    // SAV-95: the closure guideline changes the understanding prompt, so `SAV_ACK_CLOSE=on` is a new launch configuration; off keeps the previous hash.
    ...(savAckClosureEnabled(env) ? { ackClosure: SAV_ACK_CLOSURE_REVISION } : {}),
    // V1 routing: shadow and live add the routing guideline to the understanding prompt (a new launch configuration); off keeps the previous hash.
    ...(savIntakeThreadAlwaysLinkEnabled(env) ? { threadAlwaysLink: true } : {}),
    ...(savIntakeZeroToValidateEnabled(env) ? { zeroToValidate: true } : {}),
    // SAV-235: only « on » changes where a relayed mail goes (a new launch configuration); off and observe keep the previous hash.
    ...(savIntakeInternalForwardOrigin(env) === "on" ? { internalForwardOrigin: SAV_INTAKE_INTERNAL_FORWARD_REVISION } : {}),
    // SAV-239: only « on » (with zero) changes which ticket a mail goes to; off keeps the previous hash.
    ...(savIntakeOneOpenTicketEnabled(env) ? { oneOpenTicket: SAV_INTAKE_ONE_OPEN_TICKET_REVISION } : {}),
    ...(savIntakeRoutingMode(env) !== "off" ? { routing: SAV_INTAKE_ROUTING_REVISION } : {}),
    // SAV-139: the safe-archive guideline changes the understanding prompt, only with routing on; off keeps the previous hash.
    ...(savIntakeRoutingMode(env) !== "off" && savIntakeSafeArchiveEnabled(env) ? { routingSafeArchive: safeArchive } : {}),
    // SAV-139 phase 3: both change what the model is sent.
    ...(savIntakeCitationRepairEnabled(env) ? { citationRepair: SAV_INTAKE_CITATION_REPAIR_REVISION } : {}),
    ...(savIntakeBoundedConversationEnabled(env) ? { boundedConversation: SAV_INTAKE_BOUNDED_CONVERSATION_REVISION } : {}),
    accessBinding: intakeRuntimeHash({ model: env.SAV_GEMINI_API_KEY, crm: env.HUBSPOT_ACCESS_TOKEN }) });
}
/** SAV-195 switch, outside configHash: only "on" binds a run created under a configuration with the same routing key. Absent,
 * "off" or any other value keeps today's exact behaviour (a run is bound to its configuration hash only): a mistyped value must
 * never stop the agent, and get_sav_flags shows it as « autre valeur ». */
export function savIntakeReleaseBinding(env: Record<string, string | undefined>) {
  return env.SAV_INTAKE_RELEASE_BINDING === "on";
}
/** No permissive defaults, campaign resets or hidden reuse of another budget. */
export function savIntakeRuntimeConfig(env: Record<string, string | undefined> = process.env, now = new Date()): IntakeRuntimeConfig | null {
  if (env.SAV_INTAKE_RUNTIME_MODE !== "observe") return null;
  try {
    let p = savIntakeRuntimePins.parse(JSON.parse(env.SAV_INTAKE_RUNTIME_CONFIG ?? ""));
    if ((env.SAV_INTAKE_RUNTIME_POLICY?.length ?? 0) > 32_000 || (env.SAV_INTAKE_RUNTIME_RESOURCES?.length ?? 0) > 64_000) throw Error();
    const rawPolicy = JSON.parse(env.SAV_INTAKE_RUNTIME_POLICY ?? ""), policy = policySchema.parse(rawPolicy);
    const catalogue = z.array(z.object({ resource: resource, text: z.string().min(1).max(8000), approvalId: z.string().min(1).max(200),
      approvedBy: z.string().min(1).max(200), approvedAt: z.iso.datetime(), status: z.literal("approved") }).strict()).max(10).parse(JSON.parse(env.SAV_INTAKE_RUNTIME_RESOURCES ?? ""));
    if (intakeRuntimeHash(catalogue) !== p.resourcesHash || catalogue.some(r => createHash("sha256").update(r.text).digest("hex") !== r.resource.sha256 || Date.parse(r.approvedAt) > now.getTime())) throw Error();
    for (const [kind, reference] of Object.entries(policy.resources)) {
      if (!reference) continue;
      const approved = catalogue.find(entry => JSON.stringify(entry.resource) === JSON.stringify({resourceId:reference.resourceId,revisionId:reference.revisionId,sha256:reference.sha256}));
      if (!approved || kind === "multiTicketWarning" && approved.text !== policy.resources.multiTicketWarning?.text) throw Error();
    }
    // SAV-195 (195-4), switch on: a deployment without new pins (SAV-205) runs under the deployed revision instead of stopping the agent.
    if (savIntakeReleaseBinding(env) && /^[a-f0-9]{40}$/.test(env.VERCEL_GIT_COMMIT_SHA ?? env.SAV_CODE_REVISION ?? "")) p = { ...p, codeRevision: (env.VERCEL_GIT_COMMIT_SHA ?? env.SAV_CODE_REVISION)! };
    if (intakeRuntimeHash(rawPolicy) !== p.policyHash || (env.VERCEL_GIT_COMMIT_SHA ?? env.SAV_CODE_REVISION) !== p.codeRevision || env.SAV_AI_MODEL !== "gemini-3.6-flash"
      || !Number.isFinite(now.getTime()) || Date.parse(p.createdAfter) > now.getTime() || (p.budgetProfile !== SAV_INTAKE_OPERATIONAL_PROFILE && now.getTime() - Date.parse(p.createdAfter) > 86_400_000) || Date.parse(p.receivedAfter) >= Date.parse(p.expiresAt) || now.getTime() >= Date.parse(p.expiresAt)
      || (p.budgetProfile === SAV_INTAKE_OPERATIONAL_PROFILE ? !intakeOperationalTermValid(p.expiresAt,now) : Date.parse(p.expiresAt) - now.getTime() > 86_400_000) || !env.SAV_GEMINI_API_KEY || !env.HUBSPOT_ACCESS_TOKEN
      || (env.SAV_ENCRYPTION_KEY_V1?.length ?? 0) < 32) throw Error();
    const warning = policy.resources.multiTicketWarning;
    if (warning && createHash("sha256").update(warning.text).digest("hex") !== warning.sha256) throw Error();
    return { ...p, mode: "observe", policy, model: "gemini-3.6-flash", configHash: intakeRuntimeConfigurationHash(p, env), pipeline: savIntakePipeline(env),
      ...(savIntakePdfReading(env) ? { pdfReading: true } : {}),
      ...(savIntakeNoiseFilterMode(env) !== "off" ? { noiseFilter: savIntakeNoiseFilterMode(env) as "observe" | "on" } : {}),
      ...(savIntakeRoutingMode(env) !== "off" ? { routing: savIntakeRoutingMode(env) as "shadow" | "live" } : {}),
      ...(savIntakeReleaseBinding(env) ? { releaseBinding: { routingKey: intakeRuntimeRoutingKey(p, env) } } : {}) };
  } catch { throw Error("SAV_INTAKE_RUNTIME_CONFIGURATION_REQUIRED"); }
}
export type IntakeRuntimeState = "pending" | "analysing" | "observed" | "waiting" | "uncertain" | "superseded";
export type IntakeRuntimePayload = {
  revision: typeof SAV_INTAKE_RUNTIME_REVISION;
  input?: unknown; plan?: IntakePlan;
  other?: import("./other-routing").IntakeOtherQualification;
  /** SAV-92: the noise filter's verdict (codes and message id only), in observe and on. */
  noise?: import("./noise-filter").SavIntakeNoiseVerdict & { mode: "observe" | "on"; messageId: string; routed: boolean };
  /** SAV-235: the relayed-customer outcome of a team sender's mail, closed codes only. */
  internalForward?: { mode: "observe" | "on"; outcome: import("./to-validate-rules").SavIntakeInternalForwardOutcome; headerOutcome: "single" | "none" | "multiple" | "direct_recipient"; authenticated: boolean;
    authCause?: import("../other-auth").SavRelayAuthenticationCause };
  /** V1 routing (23/11): the routing decision of this mail, in shadow and live (codes, class and team recipient only). `performed` stays false here:
   * the live effect's receipts are audit rows (`routing-store.ts`). */
  routing?: import("./routing-rules").SavIntakeRoutingDecision & { mode: "shadow" | "live"; performed: false };
  attachments?: import("./attachments").IntakeAttachmentState;
  configuration?: { configHash: string; resourcesHash: string; policyHash: string; codeRevision: string; model: string };
  semantics?:import("./semantic-records").AcceptedIntakeSemantics;
  readRecovery?: import("./read-recovery").IntakeReadRecovery;
  /** Written when a wait ends on an incomplete CRM read; a resume is held, without attempt or model call, until the CRM moves. Digests only. */
  resumeProof?: import("./resume-progress").IntakeResumeProof;
  reanalysisParent?: { runId: string; payloadHash: string; sourceHash: string; messageSourceHash: string };
  /** Digest-only projection of the CRM evidence this analysis saw (SAV-45): names the
   * fields of a later CRM_CHANGED. Outside the plan fingerprint and configHash. */
  crmEvidence?: import("./crm-evidence-fingerprint").CrmEvidenceFingerprint;
  /** SAV-45: the sub-limit behind SAV_INTAKE_RUNTIME_BUDGET_EXHAUSTED, when one stopped this run. */
  budgetLimit?: import("./budget-limit").IntakeBudgetLimit;
  provenance?:unknown; traces?: unknown[]; reason?: string;
  /** Fixed when the run is created; analysis, repairs and resumes keep it. Absent: current. */
  pipeline?: SavIntakePipeline;
  /** SAV-92 (multi-request mails): each current request's own words as the current reader validated them (verbatim in the message), from its validated
   * evidence; the engine never receives them. V2's entry reads them to attribute each request to its block. Absent: none captured (single-call reader). */
  requestQuotes?: { messageId: string; requests: Array<{ id: string; quote: string }> };
  effects: "not_connected";
};
export function assertSavIntakeObservation(plan: IntakePlan) {
  if (plan.effects !== "not_connected" || plan.steps.some(step => step.status !== "not_dispatched")) throw Error("SAV_INTAKE_RUNTIME_EFFECT_REJECTED");
  const disposition = plan.decision.disposition;
  const noteHash = disposition.kind === "sender_ticket" ? disposition.renderedNoteHash : disposition.kind === "ticket" ? disposition.triageNoteHash : undefined;
  if (noteHash && (!plan.noteText || createHash("sha256").update(plan.noteText).digest("base64url") !== noteHash))
    throw Error("SAV_INTAKE_TRIAGE_NOTE_INVALID");
  if (disposition.kind === "sender_ticket" && plan.newTicket?.contactId !== null) throw Error("SAV_INTAKE_SENDER_TICKET_INVALID");
}
