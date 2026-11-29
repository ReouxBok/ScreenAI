import { caseAdmissionQualificationSchema, caseDedupeKey, SAV_CASE_SENSITIVE_FAMILIES, SAV_SMART_ENTRY_ADMISSION, SAV_SMART_ENTRY_POLICY_REVISION, type CaseAdmissionQualification, type CaseEvent, type CaseSnapshot } from "../case-types";
import { readSmartTeamTask } from "../case-smart-team-tasks";

export const SMART_PARTIAL_TRANSFER = "smart_partial_transfer";
export const SMART_UNSENT_TRANSFER = "smart_reply_cancelled";
export const SMART_PARTIAL_TRANSFER_MENTION = "La partie restante de votre demande a été transmise à notre équipe.";

export const smartAutonomyEnabled = (env: Readonly<Record<string, string | undefined>>) => env.SAV_V2_SMART_AUTONOMY === "on";

const sensitiveFamily = (family: string) => (SAV_CASE_SENSITIVE_FAMILIES as readonly string[]).includes(family);
export const smartQualifiedSensitivePart = (row: CaseAdmissionQualification["requests"][number]) =>
  sensitiveFamily(row.family) && row.provenance.kind === "team_part" && row.provenance.reason === "sensitive";

function smartSensitiveRequests(snapshot: Pick<CaseSnapshot, "admission" | "body">) {
  if (snapshot.admission?.admission !== SAV_SMART_ENTRY_ADMISSION
    || !snapshot.body.openRequests.some(row => row.status === "open" && !sensitiveFamily(row.family))) return [];
  return snapshot.body.openRequests.filter(request => sensitiveFamily(request.family));
}

export function smartSensitiveParts(snapshot: Pick<CaseSnapshot, "admission" | "body">) {
  const sensitive = smartSensitiveRequests(snapshot);
  const parts = snapshot.admission?.qualification?.requests.filter(smartQualifiedSensitivePart) ?? [];
  return sensitive.length > 0 && sensitive.every(row => row.status === "handed_off" && parts.some(part => part.requestId === row.id && part.family === row.family));
}

/** The smart admission that followed this request's own inbound, within the supplied journal. */
export function smartRequestAdmission(events: readonly CaseEvent[], requestId: string, beforeVersion: number) {
  const separator = requestId.lastIndexOf("/");
  if (separator < 1) return null;
  const gmailId = requestId.slice(0, separator);
  const inbound = events.find(event => event.kind === "inbound_confirmed" && event.dedupeKey === caseDedupeKey.inbound(gmailId));
  if (!inbound) return null;
  const admission = events.findLast(event => event.kind === "admission_decided" && event.sourceRef.type === "email" && event.sourceRef.id === gmailId
    && event.caseVersion > inbound.caseVersion && event.caseVersion < beforeVersion);
  if (admission?.detail?.target !== "agent" || admission.detail.policyRevision !== SAV_SMART_ENTRY_POLICY_REVISION) return null;
  const reason = Array.isArray(admission.detail.reasons) ? admission.detail.reasons[0] : null;
  if (reason !== "admitted" && reason !== "admitted_smart_mixed") return null;
  const recorded = admission.detail.smartRequestQualifications;
  if (recorded === undefined) return { reason, qualification: undefined };
  const parsed = caseAdmissionQualificationSchema.shape.requests.safeParse(recorded);
  return parsed.success ? { reason, qualification: parsed.data.find(row => row.requestId === requestId) ?? null } : null;
}

export function smartSensitivePartsTaken(snapshot: Pick<CaseSnapshot, "caseId" | "version" | "admission" | "body">, events: readonly CaseEvent[]) {
  const sensitive = smartSensitiveRequests(snapshot);
  if (!sensitive.length) return false;
  const journal = events.filter(event => event.caseId === snapshot.caseId && event.caseVersion <= snapshot.version);
  const current = snapshot.admission?.qualification?.requests ?? [];
  const tasks = journal.flatMap(event => {
    const task = readSmartTeamTask(event);
    return task?.kind === "sensitive_request" ? [{ event, task }] : [];
  });
  return sensitive.every(row => row.status === "handed_off" && tasks.some(({ event, task }) => {
    if (task.requestId !== row.id || task.family !== row.family) return false;
    const currentPart = current.find(part => part.requestId === row.id);
    if (currentPart) return currentPart.family === row.family && smartQualifiedSensitivePart(currentPart);
    if (event.sourceRef.type !== "email" || !row.id.startsWith(`${event.sourceRef.id}/`)) return false;
    const admission = smartRequestAdmission(journal, row.id, event.caseVersion);
    if (admission?.reason !== "admitted_smart_mixed") return false;
    const part = admission.qualification;
    // Older journals retain the same-mail mixed admission and the typed task with its exact family.
    return part === undefined || (part !== null && part.family === row.family && smartQualifiedSensitivePart(part));
  }));
}
