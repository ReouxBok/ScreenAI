import { afterEach, expect, it, vi } from "vitest";
import { executionProvider } from "../../../../test/sav-intake-execution-provider";
import { createIntakeExecutorAdapters, emailTextDiff, sameEmailHeaders } from "./execution-adapters";
import type { EffectAck, EffectIntent } from "./execution-types";

/** 02/12: HubSpot normalizes a CRM email after our POST (headers rewritten, text line endings, timestamp in ms). With
 * SAV_INTAKE_EMAIL_VERIFY_RECEIPT=on, an email proven by our own creation receipt is confirmed by meaning; off, the strict rule is unchanged.
 * Synthetic data only. */
const marker = "c".repeat(64), at = new Date("2026-12-01T15:30:00Z");
const body = "Synthetic connection failure.\nSecond synthetic line.";
const headers = JSON.stringify({ from: { email: "customer@example.invalid" }, to: [{ email: "support@example.invalid" }, { email: "team@example.invalid" }], cc: [], bcc: [] });
const properties = () => ({ hs_timestamp: at.toISOString(), hs_email_direction: "INCOMING_EMAIL", hs_email_subject: "Synthetic subject",
    hs_email_text: `${body}\n\n[Studio intake email: ${marker}]`, hs_email_headers: headers });
const create = (extra: Partial<EffectIntent> = {}): EffectIntent => ({ kind: "email_create", permission: "associate_email", key: "email:synthetic-source",
    sourceMessageId: "synthetic-source", marker, ticketId: "201", properties: properties(), ...extra });
/** `receipt`: the verified provenance of the creation (verificationIntent adds it when the creation's ACK came from our POST). */
const associate = (objectId: string, receipt = true): EffectIntent => ({ kind: "email_associate", permission: "associate_email", key: "email-association:synthetic-source:201",
    ticketId: "201", objectId, sourceMessageId: "synthetic-source", expectedProperties: properties(), ...(receipt ? { createdEmailReceipt: { effectId: "synthetic-effect", objectId } } : {}) });
const signal = () => AbortSignal.timeout(1000);
const rejected = { confirmed: false, attributed: false };
const ON = { SAV_INTAKE_EMAIL_VERIFY_RECEIPT: "on" };

function fixture(flags: Record<string, string> = {}) {
    const provider = executionProvider();
    let archived = false;
    // The fake answers without `archived`; this wrapper adds it to the email reads when a test archives the object.
    const network: typeof fetch = async (url, init) => {
        const response = await provider.network(url, init);
        if (!archived || !/\/crm\/v3\/objects\/emails\/\d+/.test(new URL(String(url)).pathname)) return response;
        return Response.json({ ...await response.json(), archived: true });
    };
    const adapter = createIntakeExecutorAdapters({ network, env: () => ({ HUBSPOT_ACCESS_TOKEN: "synthetic", ...flags }) });
    return { provider, adapter, archive: () => { archived = true; } };
}
async function created(flags: Record<string, string> = {}) {
    const f = fixture(flags), intent = create(), ack = await f.adapter.dispatch(intent, signal());
    return { ...f, intent, ack, row: f.provider.objects.emails[ack.id!] };
}
/** What HubSpot was observed to do since 01/12: headers rewritten with other key order, upper-cased addresses, reordered recipients and added keys. */
const rewrittenHeaders = JSON.stringify({ to: [{ email: "Team@Example.invalid", firstName: "" }, { email: "SUPPORT@example.invalid", raw: "Support <support@example.invalid>" }],
    from: { email: "Customer@Example.invalid", firstName: "Synthetic", raw: "Synthetic <customer@example.invalid>" }, sender: { email: "customer@example.invalid" } });
const normalizations: Record<string, (row: { properties: Record<string, string | null> }) => void> = {
    "headers rewritten": row => { row.properties.hs_email_headers = rewrittenHeaders; },
    "text with CRLF and trailing spaces": row => { row.properties.hs_email_text = `${body.replace("\n", "  \r\n")}\r\n\r\n[Studio intake email: ${marker}]  \r\n`; },
    "text with non-breaking spaces and tab": row => { row.properties.hs_email_text = `Synthetic\u00a0connection failure.\t\nSecond synthetic line.\n\n[Studio intake email: ${marker}]`; },
    "timestamp in ms": row => { row.properties.hs_timestamp = String(at.getTime()); },
    "subject padded": row => { row.properties.hs_email_subject = " Synthetic subject "; },
    "all at once": row => {
        row.properties.hs_email_headers = rewrittenHeaders; row.properties.hs_timestamp = String(at.getTime());
        row.properties.hs_email_text = `${body.replace("\n", "\r\n")} \r\n\r\n[Studio intake email: ${marker}]`;
    },
};
afterEach(() => { vi.restoreAllMocks(); });

it.each(Object.keys(normalizations))("email_create from our receipt, %s: flag off stays refused (today), flag on confirms", async name => {
    vi.spyOn(console, "warn").mockImplementation(() => { });
    for (const [flags, expected] of [[{}, rejected], [ON, { confirmed: true, attributed: true }]] as const) {
        const f = await created(flags);
        normalizations[name](f.row);
        const before = f.provider.calls.length;
        const proof = await f.adapter.verify(f.intent, f.ack, at, signal());
        expect(proof).toMatchObject(expected);
        if (expected.confirmed) expect(proof.ack).toEqual(f.ack);
        // Verification stays read-only: no POST, PATCH or PUT.
        expect(f.provider.calls.slice(before).every(c => c.method === "GET")).toBe(true);
    }
});

it("an exact email is confirmed with the flag on or off and logs nothing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
    for (const flags of [{}, ON]) {
        const f = await created(flags);
        expect(await f.adapter.verify(f.intent, f.ack, at, signal())).toMatchObject({ confirmed: true, attributed: true });
    }
    expect(warn).not.toHaveBeenCalled();
});

const realMismatches: Record<string, (row: { properties: Record<string, string | null> }) => void> = {
    subject: row => { row.properties.hs_email_subject = "Another synthetic subject"; },
    direction: row => { row.properties.hs_email_direction = "EMAIL"; },
    sender: row => { row.properties.hs_email_headers = JSON.stringify({ from: { email: "other@example.invalid" }, to: [{ email: "support@example.invalid" }, { email: "team@example.invalid" }] }); },
    "missing recipient": row => { row.properties.hs_email_headers = JSON.stringify({ from: { email: "customer@example.invalid" }, to: [{ email: "support@example.invalid" }] }); },
    "added cc": row => { row.properties.hs_email_headers = JSON.stringify({ ...JSON.parse(headers), cc: [{ email: "copy@example.invalid" }] }); },
    "unreadable headers": row => { row.properties.hs_email_headers = "not json"; },
    "missing headers": row => { row.properties.hs_email_headers = null; },
    "text changed and marker gone": row => { row.properties.hs_email_text = "Another synthetic text."; },
    // Astra P1: our marker alone proves nothing about the body.
    "deleted sentence, marker kept": row => { row.properties.hs_email_text = `Synthetic connection failure.\n\n[Studio intake email: ${marker}]`; },
    "text rewritten, marker kept": row => { row.properties.hs_email_text = `<div>Synthetic connection failure.</div>[Studio intake email: ${marker}]`; },
    "changed word": row => { row.properties.hs_email_text = `${body.replace("Second", "Third")}\n\n[Studio intake email: ${marker}]`; },
    "added bcc": row => { row.properties.hs_email_headers = JSON.stringify({ ...JSON.parse(headers), bcc: [{ email: "hidden@example.invalid" }] }); },
    "other marker": row => { row.properties.hs_email_text = `${body}\n\n[Studio intake email: ${"d".repeat(64)}]`; },
    instant: row => { row.properties.hs_timestamp = String(at.getTime() + 1000); },
    "missing timestamp": row => { delete row.properties.hs_timestamp; },
};
it.each(Object.keys(realMismatches))("a real %s mismatch stays refused with the flag on", async name => {
    vi.spyOn(console, "warn").mockImplementation(() => { });
    const f = await created(ON);
    realMismatches[name](f.row);
    expect(await f.adapter.verify(f.intent, f.ack, at, signal())).toMatchObject(rejected);
});

it("an archived object stays refused with the flag on", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => { });
    const f = await created(ON);
    f.archive();
    expect(await f.adapter.verify(f.intent, f.ack, at, signal())).toMatchObject(rejected);
});

it("without our own receipt the strict rule is kept with the flag on: marker search, operator candidate, pre-existing HubSpot email", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => { });
    // Marker search (no stored ACK).
    const search = await created(ON);
    search.row.properties.hs_email_headers = rewrittenHeaders;
    expect(await search.adapter.verify(search.intent, null, at, signal())).toMatchObject(rejected);
    // Strict control: the same search finds and confirms the untouched email.
    const exact = await created(ON);
    expect(await exact.adapter.verify(exact.intent, null, at, signal())).toMatchObject({ confirmed: true });
    // An operator-chosen candidate is not a provider receipt.
    const operator = await created(ON);
    operator.row.properties.hs_email_headers = rewrittenHeaders;
    expect(await operator.adapter.verify(operator.intent, { id: operator.ack.id, operatorCandidate: true } as EffectAck, at, signal())).toMatchObject(rejected);
    // A pre-existing HubSpot email (stored object id, no POST of ours, no marker in its text).
    const f = fixture(ON);
    f.provider.objects.emails["950"] = { id: "950", properties: { ...properties(), hs_email_text: body, hs_email_headers: rewrittenHeaders } };
    const existing = create({ objectId: "950", properties: { ...properties(), hs_email_text: body } });
    expect(await f.adapter.verify(existing, await f.adapter.dispatch(existing, signal()), at, signal())).toMatchObject(rejected);
});

it("email_associate on our created email: flag off refused (today), flag on confirmed with the instant read in ms", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => { });
    for (const flags of [{}, ON]) {
        const f = await created(flags);
        normalizations["all at once"](f.row);
        const link = associate(f.ack.id!), linkAck = await f.adapter.dispatch(link, signal());
        // Off, today's behaviour is kept as is: a timestamp in ms makes the read-back throw, so the effect stays uncertain.
        if (flags !== ON) { await expect(f.adapter.verify(link, linkAck, at, signal())).rejects.toThrow(RangeError); continue; }
        expect(await f.adapter.verify(link, linkAck, at, signal())).toMatchObject({ confirmed: true, attributed: true, ack: { id: f.ack.id },
            observedHistory: { id: `emails:${f.ack.id}`, kind: "email", at: at.toISOString() } });
    }
});

it("email_associate without the creation's receipt provenance stays strict with the flag on (creation confirmed after a lost receipt)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => { });
    const f = await created(ON);
    f.row.properties.hs_email_headers = rewrittenHeaders;
    const link = associate(f.ack.id!, false);
    expect(await f.adapter.verify(link, await f.adapter.dispatch(link, signal()), at, signal())).toMatchObject(rejected);
    // Control: the same association with the provenance is confirmed.
    const proven = associate(f.ack.id!);
    expect(await f.adapter.verify(proven, { id: f.ack.id }, at, signal())).toMatchObject({ confirmed: true });
});

it("email_associate keeps the strict rule for an email we did not create, and still requires the ticket association", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => { });
    const f = fixture(ON);
    f.provider.objects.emails["950"] = { id: "950", properties: { ...properties(), hs_email_text: body, hs_email_headers: rewrittenHeaders } };
    const foreign: EffectIntent = { ...associate("950", false), expectedProperties: { ...properties(), hs_email_text: body } };
    expect(await f.adapter.verify(foreign, await f.adapter.dispatch(foreign, signal()), at, signal())).toMatchObject(rejected);
    const ours = await created(ON);
    ours.row.properties.hs_email_headers = rewrittenHeaders;
    // No PUT: the association is missing, so the email alone proves nothing.
    expect(await ours.adapter.verify(associate(ours.ack.id!), { id: ours.ack.id }, at, signal())).toMatchObject(rejected);
});

it("the mismatch log names the differing properties only, never a value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
    const off = await created();
    normalizations["all at once"](off.row);
    await off.adapter.verify(off.intent, off.ack, at, signal());
    expect(warn).toHaveBeenLastCalledWith("sav_intake_effect_verify_mismatch",
        { kind: "email_create", fields: ["hs_timestamp", "hs_email_text", "hs_email_headers"], rule: "strict", confirmed: false, textDiff: "whitespace_only" });
    const on = await created(ON);
    on.row.properties.hs_email_subject = "Another synthetic subject";
    await on.adapter.verify(on.intent, on.ack, at, signal());
    expect(warn).toHaveBeenLastCalledWith("sav_intake_effect_verify_mismatch", { kind: "email_create", fields: ["hs_email_subject"], rule: "receipt", confirmed: false });
    const cut = await created(ON);
    realMismatches["deleted sentence, marker kept"](cut.row);
    await cut.adapter.verify(cut.intent, cut.ack, at, signal());
    expect(warn).toHaveBeenLastCalledWith("sav_intake_effect_verify_mismatch",
        { kind: "email_create", fields: ["hs_email_text"], rule: "receipt", confirmed: false, textDiff: "length_delta:-23;prefix_match:30;marker_kept" });
    const logged = JSON.stringify(warn.mock.calls);
    for (const value of ["example.invalid", "Synthetic subject", "Another synthetic", "connection failure", marker, String(at.getTime())]) expect(logged).not.toContain(value);
});

it("compares headers by meaning: case, order and added keys ignored; a missing cc or bcc is an empty one; a different bcc is refused", () => {
    expect(sameEmailHeaders(rewrittenHeaders, headers)).toBe(true);
    expect(sameEmailHeaders(JSON.stringify({ from: { email: "customer@example.invalid" }, to: [{ email: "team@example.invalid" }, { email: "support@example.invalid" }] }), headers)).toBe(true);
    expect(sameEmailHeaders(JSON.stringify({ from: { email: "customer@example.invalid" }, to: [{ email: "team@example.invalid" }, { email: "support@example.invalid" }], bcc: [{ email: "x@example.invalid" }] }), headers)).toBe(false);
    expect(sameEmailHeaders(JSON.stringify({ from: { email: "customer@example.invalid" }, to: [{ email: "support@example.invalid" }, { email: "team@example.invalid" }], cc: [{ email: "copy@example.invalid" }] }), headers)).toBe(false);
    expect(sameEmailHeaders(JSON.stringify({ from: "customer@example.invalid", to: [] }), headers)).toBe(false);
    expect(sameEmailHeaders("", headers)).toBe(false);
});

it("classifies a text difference coarsely, without content", () => {
    const ours = `${body}\n\n[Studio intake email: ${marker}]`;
    expect(emailTextDiff(null, ours)).toBe("missing");
    expect(emailTextDiff(ours.replace(/\n/g, "\r\n") + "  ", ours)).toBe("whitespace_only");
    expect(emailTextDiff("<p>Synthetic</p>", ours)).toMatch(/^length_delta:-\d+;prefix_match:0;marker_lost;html$/);
});
