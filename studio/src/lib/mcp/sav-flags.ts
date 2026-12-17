import "server-only";
import { z } from "zod";
import { smartMaxExchanges } from "@/lib/sav/cases/smart/smart-memory";
import { savV2WakeWorkflowsEnabled } from "@/lib/sav/cases/case-v2-latency-wakes";
import { savIntakePipeline } from "@/lib/sav/intake/runtime-contract";
import { safetyNetMode } from "@/lib/sav/intake/ticket-safety-net";
import type { StudioMcpTool } from "./tools";

const FLAGS_BY_LOT = {
  "Agent de tri": [
    "SAV_INTAKE_SAFE_ARCHIVE", "SAV_INTAKE_THREAD_ACK", "SAV_INTAKE_SUPPORT_DEFAULT", "SAV_INTAKE_THREAD_TICKET_LINK",
    "SAV_INTAKE_TICKET_DECIDE", "SAV_INTAKE_CITATION_REPAIR", "SAV_INTAKE_BOUNDED_CONVERSATION", "SAV_INTAKE_BODYLESS_HISTORY",
    "SAV_INTAKE_ROUTING_MODE", "SAV_ACK_CLOSE", "SAV_INTAKE_ORIGINAL_REQUEST_TICKET", "SAV_INTAKE_NOISE_FILTER",
    "SAV_INTAKE_TICKET_SAFETY_NET", "SAV_INTAKE_PDF_READING", "SAV_INTAKE_PIPELINE", "SAV_INTAKE_EXECUTION_MODE",
    "SAV_INTAKE_EVENT_DISPATCH", "SAV_INTAKE_GMAIL_MARK_READ", "SAV_INTAKE_THREAD_ALWAYS_LINK", "SAV_INTAKE_ZERO_TO_VALIDATE",
    "SAV_INTAKE_EMAIL_VERIFY_RECEIPT", "SAV_INTAKE_RELEASE_BINDING", "SAV_INTAKE_IDENTIFY_AND_ROUTE", "SAV_INTAKE_AUTO_REPLY_STRICT",
    "SAV_INTAKE_NOISE_ARCHIVE_ZERO", "SAV_INTAKE_INTERNAL_FORWARD_ORIGIN", "SAV_INTAKE_ONE_OPEN_TICKET", "SAV_INTAKE_NO_SILENT_END",
  ],
  "Agent SAV, socle et effets": [
    "SAV_CASE_RECORDING", "SAV_V2_ENTRY", "SAV_V2_UNIFIED_ENTRY", "SAV_V2_INVESTIGATION", "SAV_CASE_EFFECTS", "SAV_V2_AUTO_REPLY", "SAV_V2_TICKET_STAGES",
    "SAV_V2_HANDOFF_STAGE", "SAV_V2_CUSTOMER_REPLY_STAGE_NEW", "SAV_V2_HANDOFF_PRIORITY", "SAV_V2_J2", "SAV_V2_J2_AUTO", "SAV_V2_J2_BATCH", "SAV_V2_J2_CONTEXTUAL",
    "SAV_V2_ASK_BEFORE_HANDOFF", "SAV_V2_CLOSING_HANDOFF_REPLY", "SAV_V2_REPLY_NOTE", "SAV_V2_NEW_THREAD", "SAV_V2_NEW_THREAD_AUTO",
    "SAV_V2_OWNER_HANDOVER", "SAV_V2_OWNER_HANDOVER_POLL", "SAV_APP_TICKETS_MODE", "SAV_APP_TICKETS_UNIFIED", "SAV_APP_TICKETS_IDENTIFY", "SAV_V2_WAKE_WORKFLOWS", "SAV_V2_ATTACHMENT_MEDIA", "SAV_V2_SMART_VALIDATOR",
    "SAV_V2_ACCESS_SKILL", "SAV_V2_SETUP_RELEASE",
  ],
  "Agent SAV, smart": [
    "SAV_V2_ENTRY_SMART", "SAV_V2_SMART_SUPPORT_MODE", "SAV_V2_SMART_ACADEMY", "SAV_V2_SMART_LIVE_SEARCH", "SAV_RETRIEVAL_CARD_SIZE_FIX",
    "SAV_V2_SMART_NO_REPEAT", "SAV_V2_SMART_ATTACHMENT_IMAGES", "SAV_V2_SMART_COMMERCIAL_SPLIT", "SAV_V2_SMART_COMMERCIAL_FORWARD",
    "SAV_V2_SMART_MAX_EXCHANGES", "SAV_V2_SMART_CLOSE", "SAV_V2_SMART_AUTONOMY", "SAV_V2_SMART_SEARCH_PRECISION", "SAV_KNOWLEDGE_RELATED",
    "SAV_V2_SMART_DIAGNOSIS_SKILL", "SAV_V2_JUDGE_FORMAT_RETRY",
  ],
  "Alertes": ["SAV_HANDOFF_NOTICE", "SAV_HANDOFF_ANALYSIS_SIGNAL", "SAV_HANDOFF_SLACK_WORKED_ONLY"],
} as const;

const MODES = new Set([
  "on", "off", "shadow", "live", "auto", "draft", "supervised", "observe", "access", "qualification", "images", "images_pdf", "low", "medium", "high",
]);

export function readSavFlags(env: Readonly<Record<string, string | undefined>> = process.env, platform = process.env.VERCEL_ENV) {
  const absentValues: Partial<Record<string, string | number>> = {
    SAV_INTAKE_PIPELINE: savIntakePipeline({}),
    SAV_INTAKE_TICKET_SAFETY_NET: safetyNetMode({}),
    SAV_V2_SMART_MAX_EXCHANGES: smartMaxExchanges({}),
    SAV_V2_WAKE_WORKFLOWS: savV2WakeWorkflowsEnabled({ VERCEL_ENV: platform }) ? "on" : "off",
  };
  return Object.entries(FLAGS_BY_LOT).flatMap(([lot, keys]) => keys.map(name => {
    const value = env[name];
    if (value === undefined) {
      const fallback = absentValues[name] ?? "off";
      return { name, lot, value: typeof fallback === "number" || MODES.has(fallback) ? fallback : "autre valeur" };
    }
    if (MODES.has(value)) return { name, lot, value };
    // Only the numeric setting has a numeric representation, and only for values its reader accepts.
    if (name === "SAV_V2_SMART_MAX_EXCHANGES") {
      const count = smartMaxExchanges({ [name]: value });
      if (value === String(count)) return { name, lot, value: count };
    }
    return { name, lot, value: "autre valeur" };
  }));
}

export const studioMcpSavFlagsTool: StudioMcpTool = {
  name: "get_sav_flags",
  title: "Réglages SAV",
  description: "Valeurs filtrées des réglages SAV autorisés et lots concernés, avec leur valeur par défaut en l’absence de configuration. Lecture seule.",
  write: false,
  input: z.object({}).strict(),
  async run() { return { outcome: "done", code: "OK", message: "Réglages SAV", data: { flags: readSavFlags() } }; },
};
