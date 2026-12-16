import "server-only";
import {createHash} from "node:crypto";
import { eq } from "drizzle-orm";
import { requireDb } from "@/db";
import { savMessages,savMailboxes,savThreads } from "@/db/schema";
import { savAttachmentInventorySchema } from "../attachment-contract";
import { readSavOtherConfiguration } from "../other-observation";
import { readIntakeOtherRules, qualifyIntakeOther, type IntakeOtherQualification } from "./other-routing";
import type { IntakeLease } from "./runtime-store";
import type { SavRelayAuthenticationCause } from "../other-auth";
import { intakeForwardedOrigin, intakeQuotesMailbox, intakeQuotesTeamAddress, type IntakeForwardedOrigin } from "./message";

type OtherEvaluation =
  | { state: "catalogue_unavailable" | "not_applicable" | "evidence_unavailable" }
  | { state: "qualified"; qualification: IntakeOtherQualification };

/** Qualification is local to one current lease. Configuration never supplies
 * a global qualifiedOther permission to the decision engine. */
export async function qualifyRuntimeOther(lease:IntakeLease,live:()=>Promise<void>,env:Record<string,string|undefined>,authenticate?:typeof import("../gmail").readSavGmailOtherAuthentication): Promise<OtherEvaluation> {
  let catalogue;
  try { catalogue = readIntakeOtherRules(env.SAV_INTAKE_OTHER_RULES_JSON ?? ""); }
  catch { return { state: "catalogue_unavailable" }; }
  if (!catalogue) return { state: "catalogue_unavailable" };
  const registry=readSavOtherConfiguration(env.SAV_OTHER_OBSERVATION_RULES_JSON).registry;
  await live();const db=requireDb();
  const [message]=await db.select().from(savMessages).where(eq(savMessages.id,lease.run.messageId));
  const [thread]=await db.select().from(savThreads).where(eq(savThreads.id,lease.run.threadId));
  const [mailbox]=message?await db.select().from(savMailboxes).where(eq(savMailboxes.id,message.mailboxId)):[];
  if(!message?.gmailMessageId||!thread||!mailbox||thread.mailboxId!==mailbox.id)return { state: "evidence_unavailable" };
  const protectedContext=lease.input.conversation.data.length!==1||Boolean(thread.hubspotTicketId||thread.aiPaused||thread.humanRequestedAt);
  const inventory=savAttachmentInventorySchema.safeParse(lease.body.attachmentInventory);
  if(protectedContext || lease.body.attachments?.length) return {state:"not_applicable"};

  const input={mailboxId:mailbox.id,mailboxEmail:mailbox.email,messageId:message.id,gmailMessageId:message.gmailMessageId,gmailThreadId:thread.gmailThreadId,
    fromEmail:message.fromEmail,subject:message.subject,body:lease.body,sourceHash:lease.sourceHash,protectedContext,inventoryComplete:true};
  // Avoid even a metadata call unless an exact approved body/subject might match.
  const candidate=qualifyRuntimeCandidate(input,catalogue);if(!candidate)return {state:"not_applicable"};
  if(!inventory.success || !inventory.data.complete) return {state:"evidence_unavailable"};
  if (!registry && !catalogue.rules.some(r => r.family === "authenticated_newsletter" && r.mailboxId === input.mailboxId
    && r.subjectSha256 === requireHash(input.subject) && r.bodySha256 === requireHash(input.body.text))) return {state:"catalogue_unavailable"};
  await live();const reader=authenticate??(await import("../gmail")).readSavGmailOtherAuthentication;
  const proof=await reader({mailboxEmail:mailbox.email,messageId:message.gmailMessageId,threadId:thread.gmailThreadId,sender:message.fromEmail,signal:AbortSignal.timeout(10000)});
  await live();
  const qualification = qualifyIntakeOther(input,registry,catalogue,proof);
  if (Date.parse(catalogue.expiresAt) <= Date.now()) return { state: "catalogue_unavailable" };
  return qualification ? { state: "qualified", qualification } : { state: "not_applicable" };
}
/** Exact approved mailbox+subject+body match: the only dossiers an Other rule could qualify. */
export function qualifyRuntimeCandidate(input:{mailboxId:string;subject:string;body:{text:string}},catalogue:NonNullable<ReturnType<typeof readIntakeOtherRules>>) {
  // These digests only restrict the GET; the full qualified predicate still runs.
  const hash=(text:string)=>requireHash(text);
  return catalogue.rules.some(r=>r.mailboxId===input.mailboxId&&r.subjectSha256===hash(input.subject)&&r.bodySha256===hash(input.body.text));
}
const requireHash=(text:string)=>createHash("sha256").update(text.replace(/\r\n?/g,"\n")).digest("hex");
/** SAV-90: per-mail evidence that the current mail answers a mail of the mailbox itself (its stored quote header
 * names the mailbox address). Read only; any read failure is « no evidence », never a classification. */
export async function intakeQuotedMailboxReply(lease:Pick<IntakeLease,"run"|"provenance">,mailboxId:string) {
  const provenance=lease.provenance.get(lease.run.messageId);if(!provenance)return false;
  const [mailbox]=await requireDb().select({email:savMailboxes.email}).from(savMailboxes).where(eq(savMailboxes.id,mailboxId));
  return Boolean(mailbox&&intakeQuotesMailbox(provenance,mailbox.email));
}
/** Orientation (17/11): per-mail evidence that the current mail answers the mailbox (SAV-90) or another address of
 * the team's own domain (a colleague's offer or follow-up). Read only; a read failure is « no evidence ». */
export async function intakeQuotedReplyEvidence(lease:Pick<IntakeLease,"run"|"provenance">,mailboxId:string) {
  const provenance=lease.provenance.get(lease.run.messageId);if(!provenance)return {mailbox:false,team:false};
  const [mailbox]=await requireDb().select({email:savMailboxes.email}).from(savMailboxes).where(eq(savMailboxes.id,mailboxId));
  if(!mailbox)return {mailbox:false,team:false};
  return {mailbox:intakeQuotesMailbox(provenance,mailbox.email),team:intakeQuotesTeamAddress(provenance,mailbox.email)};
}
/** SAV-235: per-mail evidence of the customer a team member relayed, read from the stored quote headers of the current mail and its stored
 * sender and recipients. A team sender is believed only with Gmail's own dkim=pass and dmarc=pass for its domain (`readSavOtherAuthentication`,
 * threaded); without that proof the outcome is `auth_failed` and the mail keeps main's path. Read only; a read failure is « not internal »
 * (main's path), an authentication read failure is `auth_failed`, never a contact. */
export type IntakeForwardedEvidence = IntakeForwardedOrigin & { authenticated: boolean; authCause?: SavRelayAuthenticationCause };
export async function intakeForwardedOriginEvidence(lease:Pick<IntakeLease,"run"|"provenance"|"input">,mailboxId:string,
  authenticate?:typeof import("../gmail").readSavGmailRelayAuthentication):Promise<IntakeForwardedEvidence> {
  const provenance=lease.provenance.get(lease.run.messageId);if(!provenance||lease.input.message.id!==lease.run.messageId)return {state:"not_internal",authenticated:false};
  const db=requireDb();
  const [mailbox]=await db.select({email:savMailboxes.email}).from(savMailboxes).where(eq(savMailboxes.id,mailboxId));
  if(!mailbox)return {state:"not_internal",authenticated:false};
  const origin=intakeForwardedOrigin(provenance,lease.input.message.fromEmail,mailbox.email,lease.input.message.toEmails);
  if(origin.state==="not_internal")return {...origin,authenticated:false};
  const authentication=await (async():Promise<{authenticated:boolean;authCause?:SavRelayAuthenticationCause}>=>{
    const [message]=await db.select({gmailMessageId:savMessages.gmailMessageId,threadId:savMessages.threadId}).from(savMessages).where(eq(savMessages.id,lease.run.messageId));
    const [thread]=message?await db.select({gmailThreadId:savThreads.gmailThreadId}).from(savThreads).where(eq(savThreads.id,message.threadId)):[];
    if(!message?.gmailMessageId||!thread?.gmailThreadId)return {authenticated:false,authCause:"unreadable"};
    const reader=authenticate??(await import("../gmail")).readSavGmailRelayAuthentication;
    const {proof,cause}=await reader({mailboxEmail:mailbox.email,messageId:message.gmailMessageId,threadId:thread.gmailThreadId,sender:lease.input.message.fromEmail,
      signal:AbortSignal.timeout(10000)});
    return proof&&proof.sender===lease.input.message.fromEmail.trim().toLowerCase()?{authenticated:true}:{authenticated:false,authCause:cause??"unreadable"};
  })().catch(()=>({authenticated:false,authCause:"unreadable" as const}));
  return {...origin,...authentication};
}
