/**
 * SAV-164 offline replay from a private, labelled JSONL snapshot. Reads a file only.
 * No database connection, model, HubSpot, Gmail, writes or identifiers in output.
 *
 * From studio/: node_modules/.bin/tsx scripts/replay-sav-intake-triage.ts /abs/private/snapshot.jsonl
 * Each row supplies the captured engine input, policy and complete read results as
 * they were observed, and observed outcomes from the execution ledger and console
 * if available. Supply the current run and the businessKey of each confirmed
 * email_associate effect from the ledger. Outcome evidence must come from the code
 * version being measured. Keep raw provider data outside the repository.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { planSavIntake } from "../src/lib/sav/intake/engine";
import type { EngineInput, EnginePolicy, IntakeAdapters } from "../src/lib/sav/intake/engine-types";
import { intakeExecutionDecisionRoute } from "../src/lib/sav/intake/console-presentation";
import { decideIntakeRouting, intakeRoutingPlanFacts, savIntakeRoutingAnalysisSchema } from "../src/lib/sav/intake/routing-rules";
import { savIntakeSafeArchiveFacts, savIntakeToValidatePolicy } from "../src/lib/sav/intake/to-validate-rules";

type ReadSnapshot<K extends keyof IntakeAdapters> = Awaited<ReturnType<NonNullable<IntakeAdapters[K]>>>;
const acknowledgementProof = z.object({ caseId: z.uuid(), ticketId: z.string().regex(/^\d{1,30}$/), via: z.enum(["thread", "ticket"]) });
export type TriageReplaySnapshot = {
  input: EngineInput;
  policy: EnginePolicy;
  // Explicit null and false record that the lookups found no ticket and no V2 case.
  threadTicketId?: string | null;
  threadV2Case?: boolean;
  /** The runtime port's explicit result. Omission means the read was not captured. */
  verifiedAcknowledgementCase?: z.infer<typeof acknowledgementProof> | null;
  deliveryReport?: boolean;
  crmRetriesExhausted?: boolean;
  subject?: string;
  analysis?: ReadSnapshot<"analyseMessage"> | null;
  assessment?: ReadSnapshot<"assessIssues"> | null;
  identity?: ReadSnapshot<"assessIdentity"> | null;
  lookup: Record<string, ReadSnapshot<"findContactsByEmail">>;
  contacts: Record<string, ReadSnapshot<"getContact">>;
  associations: Record<string, ReadSnapshot<"directAssociations">>;
  tickets: Record<string, ReadSnapshot<"ticketsForContact">>;
  histories: Record<string, ReadSnapshot<"ticketHistory">>;
  labels: z.infer<typeof labels>;
  observed?: z.input<typeof observedOutcome>;
};
const receipt = z.object({ kind: z.string(), state: z.string(), businessKey: z.string().optional(), ack: z.object({ id: z.string().nullable().optional() }).nullable().optional() });
const observedOutcome = z.object({
  run: z.object({ id: z.uuid(), messageId: z.uuid(), version: z.number().int().positive(), state: z.string(),
    requests: z.array(z.object({ id: z.string(), kind: z.string() })).max(16) }),
  execution: z.object({ messageId: z.uuid(), runId: z.uuid().nullable(), version: z.number().int().positive(), state: z.string(),
    confirmed: z.boolean(), ticketId: z.string().nullable(), crmRecheck: z.object({ humanRequired: z.boolean() }).nullable().optional(),
    effects: z.array(receipt) }).nullable(),
  projection: z.object({ messageId: z.uuid(), runId: z.uuid(), version: z.number().int().positive(),
    view: z.string().nullable(), status: z.string().regex(/^[a-z0-9_]{1,80}$/), epoch: z.number().int(), projectedEpoch: z.number().int() }).nullable(),
});
const labels = z.object({
  customer: z.boolean(),
  sensitive: z.array(z.enum(["finance", "cancellation"])).max(16),
  expectedThreadTicketId: z.string().regex(/^\d{1,30}$/).optional(),
  hold: z.enum(["human_hold", "human_refused", "identity_pending_approval", "manual", "routing_uncertain"]).optional(),
  executionSuperseded: z.boolean().optional(),
}).strict();
const invalid = () => { throw Error("SAV_TRIAGE_REPLAY_INVALID_SNAPSHOT"); };

export function replayTriageObservedOutcome(raw: unknown, messageId: string, label: Pick<z.infer<typeof labels>, "sensitive" | "executionSuperseded" | "expectedThreadTicketId">) {
  const result = { missing: false, creationReceipts: [] as string[], sensitive: 0, archived: false, linkedToExpectedThread: false,
    currentProjection: false, acknowledgementRelayed: false, toValidateReason: null as string | null, simulatedToValidateReason: null as string | null };
  if (raw === undefined) return { ...result, missing: true };
  const { run, execution: reportedExecution, projection } = observedOutcome.parse(raw);
  if (run.messageId !== messageId) return { ...result, missing: true };
  const execution = reportedExecution?.messageId === messageId ? reportedExecution : null;
  const currentProjection = projection?.messageId === messageId && projection.runId === run.id && projection.version === run.version
    && projection.projectedEpoch === projection.epoch ? projection : null;
  result.currentProjection = Boolean(currentProjection);
  result.archived = currentProjection?.status === "routed_archived";
  if (label.expectedThreadTicketId) {
    const key = `email-association:${messageId}:${label.expectedThreadTicketId}`;
    result.linkedToExpectedThread = execution?.effects.some(effect => effect.kind === "email_associate" && effect.state === "confirmed"
      && effect.businessKey === key && Boolean(effect.ack?.id)) ?? false;
  }
  result.acknowledgementRelayed = currentProjection?.view === "completed" && currentProjection.status === "acknowledgement_only"
    || currentProjection?.status === "v2_customer_return";
  if (currentProjection?.view === "to_validate") result.toValidateReason = currentProjection.status;
  const creations = execution?.effects.filter(effect => effect.kind === "ticket_create" && effect.state === "confirmed") ?? [];
  result.creationReceipts = creations.flatMap(effect => effect.ack?.id ? [effect.ack.id] : []);
  result.missing = !currentProjection || execution !== reportedExecution || creations.length !== result.creationReceipts.length || Boolean(label.executionSuperseded && !execution)
    || Boolean(label.expectedThreadTicketId && !result.linkedToExpectedThread);
  if (currentProjection?.view === "sensitive") {
    const visible = [...new Map(run.requests.map(request => [request.id, request.kind])).values()];
    for (const expected of label.sensitive) {
      const index = visible.indexOf(expected);
      if (index !== -1) { visible.splice(index, 1); result.sensitive++; }
    }
  }
  if (label.executionSuperseded && execution)
    result.simulatedToValidateReason = intakeExecutionDecisionRoute({ run, progress: execution, rerunUndispatched: true })?.status ?? null;
  return result;
}

export async function replayTriageSnapshots(rows: TriageReplaySnapshot[]) {
  const result = { scanned: rows.length, missingEvidence: 0, missingOutcomeEvidence: 0, toValidate: {} as Record<string, number>, routingUncertain: 0,
    supportDossiersCreated: 0, archives: 0, customerMailArchived: 0, sensitiveExpected: 0, sensitiveVisible: 0,
    expectedThreadLinks: 0, linkedToExpectedThread: 0,
    simulated: { toValidate: {} as Record<string, number>, routingUncertain: 0, supportDossiersPlanned: 0, archives: 0,
      customerMailArchived: 0, customerMailLost: 0, linkedToExpectedThread: 0, otherContactLinks: 0 } };
  const creations = new Set<string>();
  const reasons = new Map<string, Set<string>>();
  const simulatedReasons = new Map<string, Set<string>>();
  for (const row of rows) {
    const messageId = row.input?.message?.id;
    if (!messageId || !row.policy || !row.lookup || !row.contacts || !row.associations || !row.tickets || !row.histories) invalid();
    const countReason = (counts: typeof reasons, reason: string) => {
      const messages = counts.get(reason) ?? new Set<string>();
      messages.add(messageId);
      counts.set(reason, messages);
    };
    const label = labels.parse(row.labels);
    result.sensitiveExpected += label.sensitive.length;
    const observed = replayTriageObservedOutcome(row.observed, messageId, label);
    if (observed.missing) result.missingOutcomeEvidence++;
    if (label.expectedThreadTicketId) result.expectedThreadLinks++;
    if (observed.linkedToExpectedThread) result.linkedToExpectedThread++;
    if (observed.archived) {
      result.archives++;
      if (label.customer) result.customerMailArchived++;
    }
    observed.creationReceipts.forEach(receiptId => creations.add(receiptId));
    if (observed.toValidateReason) countReason(reasons, observed.toValidateReason);
    result.sensitiveVisible += observed.sensitive;
    if (label.hold) {
      countReason(simulatedReasons, label.hold);
      continue;
    }
    let missing = row.threadTicketId === undefined || row.threadV2Case === undefined;
    const find = <T>(map: Record<string, T>, key: string) => {
      if (!Object.hasOwn(map, key)) { missing = true; throw Error("SAV_TRIAGE_REPLAY_MISSING_READ"); }
      return map[key];
    };
    const semantic = <T>(value: T | null | undefined): T => {
      if (value === undefined) missing = true;
      if (value == null) throw Error("SAV_TRIAGE_REPLAY_SEMANTICS_UNAVAILABLE");
      return value;
    };
    const toValidate = savIntakeToValidatePolicy({ SAV_INTAKE_THREAD_ALWAYS_LINK: "on", SAV_INTAKE_ZERO_TO_VALIDATE: "on", SAV_INTAKE_ROUTING_MODE: "live" },
      { threadTicketId: row.threadTicketId, threadV2Case: row.threadV2Case, deliveryReport: row.deliveryReport, sourceSubject: row.subject });
    const plan = await planSavIntake(row.input, {
      analyseMessage: async () => semantic(row.analysis),
      assessIssues: async () => semantic(row.assessment),
      assessIdentity: async () => semantic(row.identity),
      findContactsByEmail: async email => find(row.lookup, email),
      getContact: async id => find(row.contacts, id),
      directAssociations: async id => find(row.associations, id),
      ticketsForContact: async id => find(row.tickets, id),
      ticketHistory: async id => find(row.histories, id),
      verifyAcknowledgementCase: async () => {
        if (row.verifiedAcknowledgementCase === undefined) { missing = true; return null; }
        if (row.verifiedAcknowledgementCase === null) return null;
        const verified = acknowledgementProof.safeParse(row.verifiedAcknowledgementCase);
        if (!verified.success || verified.data.via === "ticket" && verified.data.ticketId !== row.threadTicketId) {
          missing = true;
          return null;
        }
        return verified.data;
      },
    }, { ...row.policy, toValidate: { ...row.policy.toValidate, ...toValidate, threadTicketLink: undefined,
      threadV2Case: toValidate?.threadV2Case,
      ...(row.crmRetriesExhausted ? { crmRetriesExhausted: true } : {}) } });
    if (missing) { result.missingEvidence++; continue; }
    if (plan.acknowledgementV2 && !observed.acknowledgementRelayed && !observed.missing) result.missingOutcomeEvidence++;
    const { disposition } = plan.decision;
    const message = row.input.message;
    const model = savIntakeRoutingAnalysisSchema.safeParse((row.analysis as { routing?: unknown } | undefined)?.routing);
    const routing = model.success ? model.data : null;
    const safeArchive = savIntakeSafeArchiveFacts({ plan, message: { ...message, subject: row.subject }, routing, deliveryReport: row.deliveryReport });
    const route = decideIntakeRouting({ messageId: message.id, model: routing, zeroToValidate: true, safeArchive: safeArchive ?? undefined,
      plan: intakeRoutingPlanFacts(plan), thread: { conversationLength: row.input.conversation.data.length, ticketId: row.threadTicketId ?? null,
        quotedReply: Boolean(row.policy.quotedMailboxReply || row.policy.quotedTeamReply),
        supportReply: Boolean(row.policy.quotedMailboxReply || row.input.conversation.data.some(message => message.direction === "outbound")),
        humanContext: Boolean(row.input.humanResolution || row.input.priorRequestReview), v2Case: row.threadV2Case } });
    const archived = route.action === "archive";
    const simulated = result.simulated;
    if (archived) simulated.archives++;
    if (archived && label.customer) simulated.customerMailArchived++;
    if (label.customer && (archived || disposition.kind === "no_ticket" && route.action !== "forward"
      && !plan.acknowledgementV2)) simulated.customerMailLost++;
    if (observed.simulatedToValidateReason) countReason(simulatedReasons, observed.simulatedToValidateReason);
    if (disposition.kind === "collect_context" && !archived) disposition.reasons.forEach(reason => countReason(simulatedReasons, reason));
    if (plan.progress.kind === "supervised_action" && route.action !== "forward") countReason(simulatedReasons, "supervised_action");
    if (route.action === "keep" && (disposition.kind === "sender_ticket" || disposition.kind === "ticket" && disposition.target.operation === "create"))
      simulated.supportDossiersPlanned++;
    if (route.action === "keep" && disposition.kind === "ticket" && disposition.target.operation !== "create") {
      const { ticketId, contactId } = disposition.target;
      if (ticketId === label.expectedThreadTicketId) simulated.linkedToExpectedThread++;
      const sender = message.fromEmail.trim().toLowerCase();
      if (!Object.values(row.lookup).some(read => read.status === "complete" &&
        read.data.some(contact => contact.id === contactId && contact.emails.some(email => email.trim().toLowerCase() === sender))))
        simulated.otherContactLinks++;
    }
  }
  result.supportDossiersCreated = creations.size;
  for (const [summary, counts] of [[result, reasons], [result.simulated, simulatedReasons]] as const) {
    summary.routingUncertain = counts.get("routing_uncertain")?.size ?? 0;
    counts.delete("routing_uncertain");
    summary.toValidate = Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)).map(([reason, messages]) => [reason, messages.size]));
  }
  return result;
}

async function main() {
  const [file, ...rest] = process.argv.slice(2);
  if (!file || rest.length || !isAbsolute(file)) invalid();
  const path = realpathSync(file);
  const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  if (!relative(root, path).startsWith(`..${sep}`) || !statSync(path).isFile() || statSync(path).size > 50_000_000) invalid();
  const lines = readFileSync(path, "utf8").split("\n").filter(line => line.trim());
  if (!lines.length || lines.length > 5000) invalid();
  console.log(JSON.stringify(await replayTriageSnapshots(lines.map(line => JSON.parse(line) as TriageReplaySnapshot)), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(() => { console.error("SAV_TRIAGE_REPLAY_FAILED"); process.exitCode = 1; });
