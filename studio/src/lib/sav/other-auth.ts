import "server-only";
import { createHash } from "node:crypto";
import { z } from "zod";
import { readSavAttachmentJson } from "./attachment-gmail";
const responseSchema = z.object({ id: z.string(), threadId: z.string(), payload: z.object({ headers: z.array(z.object({ name: z.string().max(200), value: z.string().max(8000) })).max(200) }) });
export type SavOtherAuthentication = Readonly<{ mailboxEmail: string; messageId: string; threadId: string; sender: string; observedAt: string; headerHash: string; bulk?: boolean }>;
const issued = new WeakSet<object>();
export const isSavOtherAuthentication = (value: SavOtherAuthentication) => issued.has(value);
/** SAV-235: why a team member's mail did not get Gmail's DKIM+DMARC proof, closed codes only (never a header value). */
export const SAV_RELAY_AUTHENTICATION_CAUSES = ["no_auth_results", "not_mx_google", "dkim_missing_or_other_domain", "dmarc_missing", "arc_failed", "unreadable"] as const;
export type SavRelayAuthenticationCause = typeof SAV_RELAY_AUTHENTICATION_CAUSES[number];
type Inspection = { proof: SavOtherAuthentication | null; cause: SavRelayAuthenticationCause | null };
const refused = (cause: SavRelayAuthenticationCause): Inspection => ({ proof: null, cause });
/** Only the Gmail API read capability may mint this transient proof. Duplicate,
 * forwarded or missing authentication evidence never authorizes classification. */
export async function readSavOtherAuthentication(input: { mailboxEmail: string; messageId: string; threadId: string; sender: string; signal: AbortSignal }, network: typeof fetch) {
  const { proof } = await inspectSavAuthentication(input, network, false);
  if (proof) issued.add(proof);
  return proof;
}
/** SAV-235: the same DKIM+DMARC proof for a team member's reply or forward (In-Reply-To/References allowed), with the closed cause of a
 * refusal. Such a proof is never registered, so it can never qualify an Other mail. */
export async function readSavRelayAuthentication(input: { mailboxEmail: string; messageId: string; threadId: string; sender: string; signal: AbortSignal }, network: typeof fetch) {
  return await inspectSavAuthentication(input, network, true);
}
async function inspectSavAuthentication(input: { mailboxEmail: string; messageId: string; threadId: string; sender: string; signal: AbortSignal }, network: typeof fetch, threaded: boolean): Promise<Inspection> {
  if (!z.email().safeParse(input.mailboxEmail).success || !z.email().safeParse(input.sender).success
    || ![input.messageId,input.threadId].every(id => /^[A-Za-z0-9_-]{1,1024}$/.test(id))) return refused("unreadable");
  const fields = ["From", "Authentication-Results", "ARC-Authentication-Results", "In-Reply-To", "References", "List-Id", "List-Unsubscribe", "Precedence"];
  const query = new URLSearchParams({ format: "metadata" }); for (const name of fields) query.append("metadataHeaders",name);
  const url = `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(input.mailboxEmail)}/messages/${input.messageId}?${query}`;
  const raw = await readSavAttachmentJson(await network(url, { method: "GET", signal: input.signal, redirect: "error" }),128*1024);
  const parsed=responseSchema.safeParse(raw); if (!parsed.success || input.signal.aborted) return refused("unreadable");
  const value=parsed.data; if(value.id!==input.messageId || value.threadId!==input.threadId) return refused("unreadable");
  const headers=(name:string)=>value.payload.headers.filter(h=>h.name.toLowerCase()===name.toLowerCase()).map(h=>h.value.replace(/\r?\n[ \t]+/g," "));
  const from=headers("From"), auth=headers("Authentication-Results");
  if(from.length!==1 || !threaded && (headers("In-Reply-To").some(v=>v.trim()) || headers("References").some(v=>v.trim()))) return refused("unreadable");
  if(auth.length!==1) return refused("no_auth_results");
  if(headers("ARC-Authentication-Results").some(v=>/\b(?:dkim|dmarc|arc)=fail\b/i.test(v))) return refused("arc_failed");
  const sender=(from[0].match(/<([^<>]+)>\s*$/)?.[1]??from[0]).trim().toLowerCase();
  if(sender!==input.sender.toLowerCase()) return refused("unreadable");
  if(!/^mx\.google\.com\s*;/i.test(auth[0])) return refused("not_mx_google");
  const clauses=auth[0].split(";").map(v=>v.trim()), domain=sender.split("@")[1];
  const dkim=clauses.filter(v=>/^dkim=pass\b/i.test(v)),dmarc=clauses.filter(v=>/^dmarc=pass\b/i.test(v));
  const signing=dkim.length===1?(dkim[0].match(/\bheader\.d=([^\s;]+)/i)?.[1]??dkim[0].match(/\bheader\.i=[^\s;]*@([^\s;]+)/i)?.[1])?.toLowerCase():undefined;
  if(dkim.length!==1 || signing!==domain) return refused("dkim_missing_or_other_domain");
  if(dmarc.length!==1 || dmarc[0].match(/\bheader\.from=([^\s;]+)/i)?.[1].toLowerCase()!==domain) return refused("dmarc_missing");
  const list=headers("List-Id"), unsubscribe=headers("List-Unsubscribe"), precedence=headers("Precedence");
  const bulk=list.length===1&&/^.{0,1000}<[^<>\s]+>\s*$/.test(list[0])&&unsubscribe.length===1&&/^\s*<(?:https:\/\/|mailto:)[^<>\r\n]+>/.test(unsubscribe[0])
    &&precedence.length<=1&&(!precedence.length||/^(?:bulk|list)\s*$/i.test(precedence[0]));
  const proof=Object.freeze({ mailboxEmail:input.mailboxEmail.toLowerCase(),messageId:input.messageId,threadId:input.threadId,sender,observedAt:new Date().toISOString(),headerHash:createHash("sha256").update(JSON.stringify([auth,list,unsubscribe,precedence])).digest("hex"),bulk });
  return { proof, cause: null };
}
