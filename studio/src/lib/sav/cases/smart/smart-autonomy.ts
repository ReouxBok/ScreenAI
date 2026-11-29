import { SAV_CASE_SENSITIVE_FAMILIES, SAV_SMART_ENTRY_ADMISSION, type CaseAdmissionQualification, type CaseSnapshot } from "../case-types";

export const SMART_PARTIAL_TRANSFER = "smart_partial_transfer";
export const SMART_UNSENT_TRANSFER = "smart_reply_cancelled";

export const smartAutonomyEnabled = (env: Readonly<Record<string, string | undefined>>) => env.SAV_V2_SMART_AUTONOMY === "on";

const sensitiveFamily = (family: string) => (SAV_CASE_SENSITIVE_FAMILIES as readonly string[]).includes(family);
export const smartQualifiedSensitivePart = (row: CaseAdmissionQualification["requests"][number]) =>
  sensitiveFamily(row.family) && row.provenance.kind === "team_part" && row.provenance.reason === "sensitive";

export function smartSensitiveParts(snapshot: Pick<CaseSnapshot, "admission" | "body">) {
  if (snapshot.admission?.admission !== SAV_SMART_ENTRY_ADMISSION) return false;
  const sensitive = snapshot.body.openRequests.filter(request => sensitiveFamily(request.family));
  const parts = snapshot.admission.qualification?.requests.filter(smartQualifiedSensitivePart) ?? [];
  return sensitive.length > 0 && sensitive.every(row => row.status === "handed_off" && parts.some(part => part.requestId === row.id && part.family === row.family))
    && snapshot.body.openRequests.some(row => row.status === "open" && !sensitiveFamily(row.family));
}
