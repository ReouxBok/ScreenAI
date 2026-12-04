/** Offline replay comparison. Each row describes one input at arrival on one SHA.
 * A missing control observation is unknown. A control bypassed by an earlier
 * decision must be recorded explicitly as "not_reached". */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";

export const controlGroups = {
  case_sensitive: "sensible", sensitive_family: "sensible", mixed_sensitive: "sensible",
  admitted_smart_mixed: "sensible", excluded_sensitive: "sensible",
  confirmed_bug: "bug_ou_hors_capacite", out_of_capability: "bug_ou_hors_capacite",
  identity_unconfirmed: "identite_non_confirmee", human_owner_present: "pris_par_un_humain",
  ticket_owner_human: "pris_par_un_humain", system_hold: "en_pause", paused: "en_pause",
  no_request: "rien_a_traiter", no_open_request: "rien_a_traiter",
  input_newer: "entree_plus_recente", admission_not_current_input: "entree_plus_recente",
  no_admission: "a_qualifier", family_unknown: "a_qualifier", family_not_admitted: "a_qualifier",
  qualification_unproven: "a_qualifier", not_admitted: "a_qualifier",
  pilot_family_not_access: "a_qualifier", block_scope_missing: "a_qualifier", access_scope_missing: "a_qualifier",
  context_incomplete: "contexte_incomplet", no_customer_input: "contexte_incomplet",
  ticket_owner_unverified: "contexte_incomplet", permission_missing: "arret_ou_droit",
  authority_missing: "arret_ou_droit", case_budget: "arret_ou_droit", deferred_budget: "arret_ou_droit",
  qualification_unavailable: "a_qualifier", admission_not_positive: "a_qualifier", case_missing: "contexte_incomplet",
  fully_paused: "en_pause", busy: "arret_ou_droit", admission_missing: "a_qualifier",
  policy_missing: "ancienne_politique", policy_invalid: "ancienne_politique", policy_changed: "ancienne_politique",
} as const;
const observation = z.enum(["passed", "refused", "not_reached", "unknown"]);
const decision = z.object({
  admitted: z.boolean(), owner: z.enum(["setup", "human", "none"]), effect: z.string().min(1),
  next: z.string().min(1), recovery: z.enum(["scheduled", "team_note", "none", "unknown"]).optional(), reason: z.string().min(1).nullable(),
}).strict();
const rowSchema = z.object({
  input: z.string().min(1), factsHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  controls: z.partialRecord(z.enum(Object.keys(controlGroups) as [keyof typeof controlGroups, ...(keyof typeof controlGroups)[]]), observation),
  decision: decision.nullable(),
}).strict();
const profileSchema = z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/), rows: z.array(rowSchema) }).strict();
type Row = z.infer<typeof rowSchema>;

function index(rows: Row[]) {
  const result = new Map<string, Row>();
  for (const row of rows) {
    if (result.has(row.input)) throw Error("Duplicate replay input");
    result.set(row.input, row);
  }
  return result;
}

export function compareAdmissionProfiles(baseline: unknown, candidate: unknown) {
  const before = profileSchema.parse(baseline), after = profileSchema.parse(candidate);
  const a = index(before.rows), b = index(after.rows);
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  const pairs = keys.map(input => {
    const left = a.get(input), right = b.get(input);
    return { input, left, right, matched: !!left?.factsHash && left.factsHash === right?.factsHash };
  });
  const controls = Object.entries(controlGroups).map(([code, group]) => {
    const control = code as keyof typeof controlGroups;
    const counts = (side: "left" | "right") => {
      let reached = 0, refused = 0, unknown = 0;
      for (const pair of pairs) {
        const value = pair.matched && pair[side]?.controls?.[control];
        if (!value || value === "unknown") unknown++;
        else if (value !== "not_reached") { reached++; if (value === "refused") refused++; }
      }
      return { reached, refused, unknown, rate: reached ? refused / reached : null };
    };
    const treatment = group === "ancienne_politique" ? "proposed_removal" : "kept";
    return { control, group, treatment, baseline: counts("left"), candidate: counts("right") };
  });
  const transitions = pairs.map(({ input, left, right, matched }) => {
    const baseline = left?.decision, candidate = right?.decision;
    if (!matched || !baseline || !candidate) return { input, status: "non_evaluable" as const };
    const fields = Object.keys(decision.shape) as (keyof typeof baseline)[];
    const differences = fields.filter(key => baseline[key] !== candidate[key]);
    const reason = candidate.reason;
    const group = reason && Object.hasOwn(controlGroups, reason) ? controlGroups[reason as keyof typeof controlGroups] : null;
    const recoveryUnverified = !candidate.admitted && (group === "a_qualifier" || group === "contexte_incomplet") &&
      candidate.recovery !== "scheduled" && candidate.recovery !== "team_note";
    return { input, status: differences.length ? "changed" as const : "same" as const, differences, recoveryUnverified, baseline, candidate };
  });
  return { baseline: before.sha, candidate: after.sha, inputs: keys.length, controls, transitions };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [before, after] = process.argv.slice(2);
  if (!before || !after) throw Error("Expected baseline and candidate JSON files");
  console.log(JSON.stringify(compareAdmissionProfiles(JSON.parse(readFileSync(before, "utf8")), JSON.parse(readFileSync(after, "utf8"))), null, 2));
}
