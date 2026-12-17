import type { IntakeTicket, IntakeHistory } from "../src/lib/sav/intake/engine-types";
import type { GmailRequest } from "../src/lib/sav/intake/execution-adapters";
/** No sockets: every accepted provider request is explicitly implemented here. */
export function executionProvider(sender = "customer@example.invalid") {
    let sequence = 900;
    const objects: Record<string, Record<string, {
        id: string;
        properties: Record<string, string | null>;
    }>> = {
        tickets: {}, notes: {}, emails: {}, calls: {}, meetings: {}, tasks: {}
    };
    const links = new Map<string, string[]>(), calls: {
        path: string;
        method: string;
        body: unknown;
    }[] = [], sent: Record<string, unknown> = {};
    // Owner history of the tickets this fake created (oldest first), as `propertiesWithHistory` reads it.
    const ownerHistory = new Map<string, { value: string; timestamp: string }[]>();
    let contacts = [{
            id: "101", emails: [sender]
        }];
    let gmailIncoming = "incoming", gmailThread = "gmail-thread";
    const network: typeof fetch = async (url, init) => {
        const u = new URL(String(url)), path = u.pathname, method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({
            path, method, body
        });
        if (u.origin !== "https://api.hubapi.com")
            throw Error("EXTERNAL_NETWORK_FORBIDDEN");
        if (path === "/crm/v3/objects/contacts/search")
            return Response.json({
                total: contacts.length, results: contacts.map(c => ({
                    id: c.id, properties: {
                        email: c.emails[0], hs_additional_emails: c.emails.slice(1).join(";")
                    }
                }))
            });
        const contact = path.match(/^\/crm\/v3\/objects\/contacts\/(\d+)$/);
        if (contact) {
            const c = contacts.find(c => c.id === contact[1]);
            if (!c)
                throw Error("FAKE_CONTACT_MISSING");
            return Response.json({
                id: c.id, properties: {
                    email: c.emails[0], hs_additional_emails: c.emails.slice(1).join(";")
                }
            });
        }
        if (path === "/crm/v3/pipelines/tickets/0")
            return Response.json({
                id: "0", stages: [{
                        id: "1", metadata: {
                            isClosed: "false"
                        }
                    }, {
                        id: "2", metadata: {
                            isClosed: "false"
                        }
                    }, {
                        id: "3", metadata: {
                            isClosed: "false"
                        }
                    }, {
                        id: "4", metadata: {
                            isClosed: "true"
                        }
                    }]
            });
        const historyTypes = ["calls", "emails", "notes", "meetings", "tasks"];
        const labels = path.match(/^\/crm\/v4\/associations\/tickets\/(calls|emails|notes|meetings|tasks)\/labels$/);
        if (labels) return Response.json({ results: [{ category: "HUBSPOT_DEFINED", label: null, typeId: 1000 + historyTypes.indexOf(labels[1]) }] });
        const assoc = path.match(/^\/crm\/v4\/objects\/(contacts|tickets|notes|emails|calls|meetings|tasks)\/(\d+)\/associations\/(?:default\/)?(contacts|tickets|notes|emails|calls|meetings|tasks)(?:\/(\d+))?$/);
        if (assoc) {
            const [, type, id, to, target] = assoc, key = `${type}:${id}:${to}`;
            if (method === "PUT") {
                const values = links.get(key) ?? [];
                if (!values.includes(target))
                    values.push(target);
                links.set(key, values);
                const reverse = `${to}:${target}:${type}`;
                links.set(reverse, [...new Set([...(links.get(reverse) ?? []), id])]);
                return new Response(null, {
                    status: 204
                });
            }
            return Response.json({
                results: (links.get(key) ?? []).map(id => ({
                    toObjectId: id, associationTypes: [{
                            category: "HUBSPOT_DEFINED", typeId: 449
                        }]
                }))
            });
        }
        const collection = path.match(/^\/crm\/v3\/objects\/(tickets|notes|emails|calls|meetings|tasks)(?:\/(batch\/read|search|\d+))?$/);
        if (collection) {
            const [, type, tail] = collection, rows = objects[type];
            if (method === "POST" && !tail) {
                const id = String(++sequence), properties = {
                    ...body.properties
                };
                if (type === "tickets") {
                    properties.createdate = new Date().toISOString();
                    properties.hubspot_owner_id = body.properties.hubspot_owner_id ?? null;
                    ownerHistory.set(id, [{ value: properties.hubspot_owner_id ?? "", timestamp: properties.createdate }]);
                    // A team ticket (sender_ticket) is created without any association.
                    const cid = body.associations?.[0]?.to.id;
                    if (cid) {
                        links.set(`tickets:${id}:contacts`, [cid]);
                        links.set(`contacts:${cid}:tickets`, [...(links.get(`contacts:${cid}:tickets`) ?? []), id]);
                    }
                    for (const assoc of (body.associations ?? []).slice(1)) {
                        const activity = historyTypes[assoc.types[0].associationTypeId - 1000];
                        if (!activity) throw Error("FAKE_ACTIVITY_ASSOCIATION_INVALID");
                        const key = `tickets:${id}:${activity}`;
                        links.set(key, [...new Set([...(links.get(key) ?? []), String(assoc.to.id)])]);
                    }
                }
                // 18/11 (SAV-93): a note created ON its ticket (HubSpot v3 `associations`, note → ticket HUBSPOT_DEFINED 228), linked both ways like a PUT.
                if (type === "notes" && body.associations) {
                    for (const assoc of body.associations) {
                        if (assoc.types?.[0]?.associationCategory !== "HUBSPOT_DEFINED" || assoc.types[0].associationTypeId !== 228) throw Error("FAKE_NOTE_ASSOCIATION_INVALID");
                        const target = String(assoc.to.id);
                        links.set(`notes:${id}:tickets`, [...new Set([...(links.get(`notes:${id}:tickets`) ?? []), target])]);
                        links.set(`tickets:${target}:notes`, [...new Set([...(links.get(`tickets:${target}:notes`) ?? []), id])]);
                    }
                }
                if (type === "emails") {
                    const headers = JSON.parse(properties.hs_email_headers);
                    properties.hs_email_from_email = headers.from.email;
                    properties.hs_email_to_email = headers.to.map((r: {
                        email: string;
                    }) => r.email).join(";");
                }
                rows[id] = {
                    id, properties
                };
                return Response.json({
                    id
                });
            }
            if (method === "PATCH") {
                Object.assign(rows[tail].properties, body.properties);
                return Response.json({
                    id: tail
                });
            }
            const select = (row: {
                id: string;
                properties: Record<string, string | null>;
            }, fields: string[]) => ({
                id: row.id, properties: Object.fromEntries(fields.filter(k => Object.hasOwn(row.properties, k)).map(k => [k, row.properties[k]]))
            });
            if (tail === "batch/read")
                return Response.json({
                    status: "COMPLETE", results: body.inputs.map((i: {
                        id: string;
                    }) => select(rows[i.id], body.properties))
                });
            if (tail === "search") {
                const marker = body.filterGroups[0].filters[0].value;
                return Response.json({
                    results: Object.values(rows).filter(r => Object.values(r.properties).some(v => v?.includes(marker))).map(r => select(r, body.properties))
                });
            }
            if (method === "GET" && type === "tickets" && u.searchParams.get("propertiesWithHistory") === "hubspot_owner_id") {
                if (!rows[tail])
                    throw Error("FAKE_OBJECT_MISSING");
                // Newest first, as HubSpot answers; a value a test set directly is appended as a later change.
                const history = [...(ownerHistory.get(tail) ?? [])], now = rows[tail].properties.hubspot_owner_id ?? "";
                const last = history.at(-1);
                if (last && last.value !== now) history.push({ value: now, timestamp: new Date(Math.max(Date.now(), Date.parse(last.timestamp) + 1000)).toISOString() });
                return Response.json({ id: tail, properties: {}, propertiesWithHistory: { hubspot_owner_id: history.reverse() } });
            }
            if (method === "GET") {
                if (!rows[tail])
                    throw Error("FAKE_OBJECT_MISSING");
                return Response.json(select(rows[tail], (u.searchParams.get("properties") ?? "").split(",")));
            }
        }
        throw Error(`UNEXPECTED_FAKE_HUBSPOT_REQUEST:${method}:${path}`);
    };
    const gmail: GmailRequest = async <T>(_mailbox: string, path: string, init?: RequestInit) => {
        calls.push({
            path: `gmail/${path}`, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined
        });
        if (path.startsWith("threads/"))
            return {
                id: gmailThread, messages: [{
                        id: gmailIncoming, labelIds: ["INBOX"]
                    }]
            } as T;
        if (path === "messages/send") {
            const body = JSON.parse(String(init?.body)), raw = Buffer.from(body.raw, "base64url").toString("utf8"), [headers, ...rest] = raw.split("\r\n\r\n");
            const entries = headers.split("\r\n").map(h => ({
                name: h.slice(0, h.indexOf(":")), value: h.slice(h.indexOf(":") + 1).trim()
            }));
            const id = `sent-${++sequence}`;
            sent[id] = {
                id, threadId: body.threadId, internalDate: String(Date.now()), labelIds: ["SENT"], payload: {
                    mimeType: "text/plain", headers: entries, body: {
                        data: Buffer.from(rest.join("\r\n\r\n"), "base64").toString("base64url")
                    }
                }
            };
            return {
                id, threadId: body.threadId
            } as T;
        }
        if (path.startsWith("messages?"))
            return {
                messages: Object.keys(sent).map(id => ({
                    id, threadId: gmailThread
                }))
            } as T;
        const id = path.match(/^messages\/([^?]+)/)?.[1];
        if (id && sent[id])
            return sent[id] as T;
        throw Error("UNEXPECTED_FAKE_GMAIL_REQUEST");
    };
    function seedTicket(t: Partial<IntakeTicket> = {}) {
        const id = t.id ?? "201", properties = {
            subject: t.subject ?? "Synthetic connection failure", content: t.content ?? "Synthetic full request", hs_pipeline: "0", hs_pipeline_stage: t.stage === "closed" ? "4" : t.stage === "new" ? "1" : "2", hubspot_owner_id: t.ownerId === undefined ? null : t.ownerId, createdate: t.createdAt ?? new Date(Date.now() - 86400000).toISOString(), ...(t.closedAt ? {
                hs_last_closed_date: t.closedAt
            } : {})
        };
        objects.tickets[id] = {
            id, properties
        };
        links.set(`tickets:${id}:contacts`, t.contactIds ?? ["101"]);
        for (const cid of t.contactIds ?? ["101"])
            links.set(`contacts:${cid}:tickets`, [id]);
        return id;
    }
    return {
        network, gmail, calls, objects, links, sent, seedTicket, ownerHistory, setContacts: (v: typeof contacts) => { contacts = v; }, setGmail: (id: string, thread: string) => { gmailIncoming = id; gmailThread = thread; }, histories: [] as IntakeHistory
    };
}
