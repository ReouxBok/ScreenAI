import {
  SAV_CASE_SENSITIVE_FAMILIES, SAV_SMART_ENTRY_ADMISSION, SAV_SMART_ENTRY_FAMILY, SAV_SMART_ENTRY_POLICY_REVISION, isSmartSupportProvenance,
  type CaseAdmissionQualification, type CaseEvent, type CaseSnapshot,
} from "./case-types";

/*
 * SAV-169 (prod 30/11): after the smart relaunch, cases and mails qualified by the earlier entry stayed out of the smart path. Pure: reads only the values given.
 *
 * `SAV_V2_SMART_REQUALIFY=on` (exactly), and only with `SAV_V2_ENTRY_SMART=on`. Off: every caller is byte-identical to before.
 *   1. A mail read by the smart entry keeps no leftover hint of a request V1 never opened (an acknowledgement next to a support request): such a hint is not a
 *      request of the case and used to make the whole smart decision `qualification_unproven`. A sensitive hint is always kept (finance, cancellation...).
 *   2. A case admitted before the relaunch (classic admission, not smart) whose open requests are all of the smart family, none sensitive, and which never
 *      got a confirmed reply (no outbound mail in its journal) is requalified through the smart entry on its next customer input, instead of going to the team
 *      for `policy_missing` (no historical policy is configured under the smart entry). An `access` request keeps its block: it is never requalified here.
 *   3. A refused evaluation of a waiting case is remembered per mail and revision (`smart-refusal-memo.ts`): the same mail is not read again at every pass.
 * Nothing here sends, creates a ticket or writes: the admission store decides again under its lock, and every later guard (sensitivity, owner, pause) stands.
 */

type Env = Readonly<Record<string, string | undefined>>;
export const SAV_V2_SMART_REQUALIFY_ENV = "SAV_V2_SMART_REQUALIFY";
export const savV2SmartRequalifyOn = (env: Env) => env[SAV_V2_SMART_REQUALIFY_ENV] === "on" && env.SAV_V2_ENTRY_SMART === "on";

const sensitive = (family: string) => (SAV_CASE_SENSITIVE_FAMILIES as readonly string[]).includes(family);

/** (1) The hints a smart reading leaves: those it covers or that are sensitive are kept by the caller's rule; an uncovered non-sensitive hint of a request
 * the relay did not open is dropped. Returns the hints unchanged when the proven reading is not the smart entry's. */
export function smartRequalifyHints(kept: CaseAdmissionQualification["requests"], proven: CaseAdmissionQualification, openedIds: ReadonlySet<string>) {
  if (!proven.requests.some(row => isSmartSupportProvenance(row.provenance))) return kept;
  return kept.filter(hint => sensitive(hint.family) || openedIds.has(hint.requestId));
}

/** (2) Whether this case was admitted before the relaunch and may be requalified by the smart entry now. */
export function caseSmartRequalifiable(snapshot: Pick<CaseSnapshot, "admission" | "body" | "sensitivity">, events: readonly Pick<CaseEvent, "kind">[]): boolean {
  const admission = snapshot.admission;
  if (!admission || (admission.admission === SAV_SMART_ENTRY_ADMISSION && admission.policyRevision === SAV_SMART_ENTRY_POLICY_REVISION)) return false;
  if (snapshot.sensitivity !== "none" || snapshot.body.openRequests.some(row => sensitive(row.family) && row.status !== "resolved")) return false;
  const open = snapshot.body.openRequests.filter(row => row.status === "open");
  if (!open.length || open.some(row => row.family !== SAV_SMART_ENTRY_FAMILY)) return false;
  return !events.some(event => event.kind === "outbound_observed");
}
