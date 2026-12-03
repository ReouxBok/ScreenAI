import "server-only";
import { requestSavHubspot } from "../hubspot-transport";
import { intakeExecutionConfig, readIntakeExecutionAuthority } from "../intake/execution-policy";
import { v2HubspotOwnerId } from "./intake-boundary";

/**
 * SAV-190 (Ugo 03/12, decided route): a mail the Agent de tri transmits to the Agent SAV on an EXISTING ticket (linked or reopened) whose ticket has NO
 * owner. V1 never writes an owner on an existing ticket (`intake/executor.ts`, R1), so the case admitted for the agent waited for ever
 * (`awaiting_v2_attribution`: 23 of the 37 waiting cases of the 7 days to 03/12 were linked or reopened tickets). The route: no owner -> Setup (the
 * V2 owner); a person's ticket stays theirs. Here, at the transmission (the relay of V1's confirmed mail, admission just decided): read the owner again,
 * write the V2 owner only if it is still empty, read it again; the relay attributes on that last reading, as for any ticket already in Setup's name.
 * A person seen at any read is never overwritten. HubSpot has no conditional write (no compare-and-set on `hubspot_owner_id`): a person who takes the
 * ticket between the read just before and the PATCH IS overwritten, and that cannot be closed here (review Astra 03/12, P1). Decision of Ugo (03/12):
 * `assign_v2_owner` stays OUT of the authority; this code does nothing without it. Never on a person's assignment (`ownerHandover`, intake-boundary).
 * Without it in the authority: not one read or write more, the case waits exactly as before; once granted, the relay catch-up takes the waiting stock.
 */
export const SAV_V2_CLAIM_UNOWNED_PERMISSION = "assign_v2_owner" as const;

type Env = Record<string, string | undefined>;
type ReadOwner = (ticketId: string) => Promise<string | null | undefined>;
export type UnownedClaimDeps = {
  env: Env;
  rightGranted?: () => Promise<boolean>;
  assign?: (ticketId: string, ownerId: string) => Promise<void>;
};

async function rightInAuthority(env: Env) {
  const config = intakeExecutionConfig(env);
  if (!config) return false;
  try { return (await readIntakeExecutionAuthority(config)).policy.mutations.includes(SAV_V2_CLAIM_UNOWNED_PERMISSION); } catch { return false; }
}

function assignOwner(env: Env) {
  return async (ticketId: string, ownerId: string) => {
    await requestSavHubspot<unknown>(`/crm/v3/objects/tickets/${ticketId}`, {
      method: "PATCH", cache: "no-store", signal: AbortSignal.timeout(20_000), body: JSON.stringify({ properties: { hubspot_owner_id: ownerId } }),
      headers: { Authorization: `Bearer ${env.HUBSPOT_ACCESS_TOKEN}`, Accept: "application/json", "Content-Type": "application/json" },
    }, status => `HUBSPOT_HTTP_${status}`);
  };
}

/** The owner as it reads after the claim (the V2 owner when taken), or the reading that stopped it. Codes only in the log. */
export async function claimUnownedTicket(ticketId: string, readOwner: ReadOwner, deps: UnownedClaimDeps): Promise<string | null | undefined> {
  const ownerId = v2HubspotOwnerId(deps.env);
  if (!ownerId || !/^\d{1,30}$/.test(ticketId) || !await (deps.rightGranted ?? (() => rightInAuthority(deps.env)))()) return null;
  const before = await readOwner(ticketId);
  if (before !== null) {
    console.info("sav_v2_unowned_claim", { ticketId, outcome: before === undefined ? "owner_unread" : "owned_since" });
    return before;
  }
  try { await (deps.assign ?? assignOwner(deps.env))(ticketId, ownerId); }
  catch (error) {
    // The case keeps waiting; the relay catch-up tries again. A code only, never the response body.
    const errorCode = error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message) ? error.message : "unexpected";
    console.warn("sav_v2_unowned_claim", { ticketId, outcome: "write_failed", errorCode });
    return null;
  }
  const after = await readOwner(ticketId);
  console.info("sav_v2_unowned_claim", { ticketId, outcome: after === ownerId ? "claimed" : "changed_after_write" });
  return after;
}
