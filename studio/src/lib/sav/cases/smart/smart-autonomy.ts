import { caseAdmissionQualificationSchema, caseDedupeKey, SAV_CASE_SENSITIVE_FAMILIES, SAV_SMART_ENTRY_POLICY_REVISION, type CaseAdmissionQualification, type CaseEvent } from "../case-types";

export const SMART_PARTIAL_TRANSFER = "smart_partial_transfer";
export const SMART_UNSENT_TRANSFER = "smart_reply_cancelled";
export const SMART_PARTIAL_TRANSFER_MENTION = "La partie restante de votre demande a été transmise à notre équipe.";
export const mentionsTeamTransfer = (body: string) => body.includes(SMART_PARTIAL_TRANSFER_MENTION) ||
  /(?:transmi(?:s|se)|transmet(?:tons)?|transfér(?:é|ée|ons)|confi(?:é|ée|ons))[^.!?\n]{0,80}(?:équipe|collègues)|(?:équipe|collègues)[^.!?\n]{0,48}(?:reprend|prend(?:ra)? en charge|s.occupera)/iu.test(body);


export const smartAutonomyEnabled = (env: Readonly<Record<string, string | undefined>>) => env.SAV_V2_SMART_AUTONOMY === "on";

const sensitiveFamily = (family: string) => (SAV_CASE_SENSITIVE_FAMILIES as readonly string[]).includes(family);
export const smartQualifiedSensitivePart = (row: CaseAdmissionQualification["requests"][number]) =>
  sensitiveFamily(row.family) && row.provenance.kind === "team_part" && row.provenance.reason === "sensitive";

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
