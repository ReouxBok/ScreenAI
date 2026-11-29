import { createHash } from "node:crypto";
import { SMART_DIAGNOSIS_SKILL_V1 } from "./smart-diagnosis-skill.v1";

const hash = createHash("sha256").update(SMART_DIAGNOSIS_SKILL_V1, "utf8").digest("hex");

export function smartDiagnosisSkill(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env.SAV_V2_SMART_DIAGNOSIS_SKILL === "on" ? { text: SMART_DIAGNOSIS_SKILL_V1, hash } : null;
}
