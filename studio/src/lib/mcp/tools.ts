import "server-only";
import { savIntakeNoSilentEndEnabled } from "@/lib/sav/intake/to-validate-rules";
import { countIntakeWithoutHubspotAction } from "@/lib/sav/intake/no-silent-end";
import { z } from "zod";
import { studioMcpSavFlagsTool } from "./sav-flags";
import { v2DailyReport, v2DailyReportInput } from "@/lib/sav/cases/v2-daily-report";
import { listV2Cases, v2InventoryInput } from "@/lib/sav/cases/v2-inventory";
import { readSmartTraceSummaries, readSmartTracesForThread } from "@/lib/sav/cases/smart/smart-trace-store";
import { readSmartShadowReport, smartShadowReportInput } from "@/lib/sav/cases/smart/smart-shadow-report";
import { readSmartReplayReport, smartReplayReportInput } from "@/lib/sav/cases/smart/smart-shadow-replay-report";
import { readSavAppTicketsReport } from "@/lib/sav/cases/app-tickets";
import type { SavClerkUser } from "@/lib/sav/intake/console-auth";
import { listIntakeConsole } from "@/lib/sav/intake/console-store";
import { readIntakeConsoleDetail } from "@/lib/sav/intake/console-detail";
import { readIntakeRunDiagnostics } from "@/lib/sav/intake/run-diagnostics";
import { intakeBudgetOwnerFor, readIntakeBudgetPanel } from "@/lib/sav/intake/budget-admin";
import { savIntakeViewLabels, savIntakeViewSchema } from "@/lib/sav/intake/contract";
import { readSchedulerPulse } from "@/lib/sav/intake/monitoring-read";
import { intakeProjectionLabel, intakeReasonLabel, intakeBlockedRowLabel, intakeRetryLabel, intakeBlockedSubCause, intakeSchedulerStopped, INTAKE_SCHEDULER_STOPPED_LABEL } from "@/lib/sav/intake/console-presentation";
import { readOperatorPanel } from "@/lib/sav/intake-ux/operator-commands";
import { manualOtherUnavailableLabels } from "@/lib/sav/intake/manual-other-classification";
import { savCompletionBlockerLabels, savCompletionPrecheckLabels } from "@/lib/sav/completion-blockers";
import { intakeExecutionAuthorityLabels } from "@/lib/sav/intake/execution-authority";
import { intakeDossierView, intakeDossierActions, intakeEffectLabels, intakeEffectStateLabels, intakeRouteLabel, intakeEffectsTitle, readIntakeManualOther, type IntakeConsoleDetail } from "@/lib/sav/intake/dossier-view";

/** Uniform tool result. A refusal is an answer, not a transport error. */
/** uncertain: a write may have been applied but its result is not established; the agent re-reads, never retries blindly. */
export type StudioMcpResult = { outcome: "done" | "already_done" | "refused" | "uncertain"; code: string; message: string; data?: unknown };
type Staff = { id: string; email: string; role: string; name: string | null };
export type StudioMcpContext = { user: NonNullable<SavClerkUser>; staff: Staff };
export type StudioMcpTool = { name: string; title: string; description: string; write: boolean; input: z.ZodObject;
  run(context: StudioMcpContext, input: never): Promise<StudioMcpResult> };

const done = (data: unknown, message = "OK"): StudioMcpResult => ({ outcome: "done", code: "OK", message, data });
const refused = (code: string, message: string): StudioMcpResult => ({ outcome: "refused", code, message });
/** Bounded text of the latest inbound message: what the dossier page shows, never the whole history. */
export const STUDIO_MCP_MESSAGE_CHARS = 4000;
const viewSchema = z.union([z.literal("processing"), savIntakeViewSchema]);

/** Identifies one dossier state. Write tools echo it back; the server re-reads and refuses a mismatch. */
export function intakeVersionToken(data: IntakeConsoleDetail) {
  const current = data.current;
  return Buffer.from(JSON.stringify({ v: 1, threadId: data.thread.id, messageId: data.latestMessageId, runId: current?.id ?? null,
    version: current?.version ?? null, sourceHash: current?.sourceHash ?? null, epoch: data.projection.epoch })).toString("base64url");
}
/** The dossier as the console page states it, from the same projector and derivations. */
export function intakeDossierSummary(data: IntakeConsoleDetail) {
  const view = intakeDossierView(data), { current, plan, disposition, target } = view;
  const latest = data.messages.find(message => message.id === data.latestMessageId) ?? null;
  const effects = data.progress?.effects ?? [];
  return {
    threadId: data.thread.id, subject: data.thread.subject || "Nouvelle demande", version: current?.version ?? null,
    status: { view: data.projection.view, code: data.projection.status,
      label: view.dirty ? "Mise à jour du traitement en cours" : intakeReasonLabel(data.projection.reason) ?? intakeProjectionLabel(data.projection.status, data.uncertainty) },
    locks: { humanHeld: data.humanHeld, paused: data.thread.paused, handledExternally: data.handledExternally, blocked: Boolean(view.blocked),
      unsettledEffects: effects.filter(effect => ["dispatched", "acked", "uncertain"].includes(effect.state)).length,
      uncertainExecution: data.progress?.state === "uncertain", pendingHumanEvent: data.choices.some(event => ["pending", "reading"].includes(event.state)),
      holdEpoch: data.projection.epoch, completionBlockers: data.completionBlockers ?? [], completionPrecheck: data.completionPrecheck ?? null },
    confirmedCurrent: data.confirmedCurrent,
    decision: plan ? { classification: plan.decision.classification, route: intakeRouteLabel(disposition),
      contactId: target?.contactId ?? null, ticketId: target && target.operation !== "create" ? target.ticketId : null } : null,
    candidates: { contactIds: view.contacts, ticketIds: view.tickets },
    question: view.question, handoff: view.handoff,
    // Provenance as the page states it: effects of the current run, or retained from another run/version.
    execution: data.progress ? { executionId: data.progress.executionId, runId: data.progress.runId, version: data.progress.version, state: data.progress.state,
      applicability: view.currentEffects ? "current" as const : "historical" as const, title: intakeEffectsTitle(view.currentEffects),
      currentRunId: current?.id ?? null, currentVersion: current?.version ?? null } : null,
    effects: effects.map(effect => ({ kind: effect.kind, label: intakeEffectLabels[effect.kind] ?? effect.kind, state: effect.state,
      stateLabel: intakeEffectStateLabels[effect.state] ?? effect.state, confirmedAt: effect.confirmedAt?.toISOString() ?? null })),
    waitingReason: data.progress?.reason ? intakeReasonLabel(data.progress.reason) : null,
    executionAuthority: data.executionAuthority && data.executionAuthority !== "valid" ? { state: data.executionAuthority, label: intakeExecutionAuthorityLabels[data.executionAuthority] } : null,
    linkedTicketId: data.confirmedCurrent ? data.progress?.ticketId ?? null : null,
    lastMessage: latest ? { id: latest.id, fromEmail: latest.fromEmail, receivedAt: latest.receivedAt?.toISOString() ?? null,
      text: latest.body.text.slice(0, STUDIO_MCP_MESSAGE_CHARS), truncated: latest.body.text.length > STUDIO_MCP_MESSAGE_CHARS,
      attachments: latest.body.attachments.map(a => a.filename) } : null,
    history: { messages: data.messages.length, truncated: data.historyTruncated },
    versionToken: intakeVersionToken(data),
  };
}

/** The write tools this staff member could use now, with the dossier page's own conditions and
 * the same async readers (operator panel, manual Other binding). Advisory: each write re-checks. */
export async function intakeAvailableActions(data: IntakeConsoleDetail, staff: Staff) {
  const view = intakeDossierView(data), actions = intakeDossierActions(data, view, staff);
  const panel = actions.administrator && actions.operatorBinding ? await readOperatorPanel(actions.operatorBinding).catch(() => null) : null;
  const manualOther = await readIntakeManualOther(data, actions.manualOther).catch(() => null);
  return [
    { tool: "close_handled_outside", available: actions.closeHandledOutside, requires: "attestHandled: true, handling {kind: open_ticket (ticketId) | human_takeover | customer_answered | nothing_to_follow, evidence} ; un transfert seul ne prouve pas la prise en charge",
      unavailableReason: !actions.closeHandledOutside && (actions.completionPrecheck || actions.completionBlockers.length) ? [...(actions.completionPrecheck ? [savCompletionPrecheckLabels[actions.completionPrecheck]] : []), ...actions.completionBlockers.map(blocker => savCompletionBlockerLabels[blocker])].join(" ") : null },
    { tool: "classify_invalid_source_other", available: actions.classifyInvalidSource, requires: "attest: true" },
    { tool: "classify_other", available: Boolean(manualOther?.binding), requires: "attest: true, reason",
      unavailableReason: manualOther?.reason ? manualOtherUnavailableLabels[manualOther.reason] : null },
    { tool: "release_hold", available: actions.releaseHold, requires: "reason" },
    { tool: "record_choice", available: actions.recordChoice, requires: "kind, reason ; contactId/ticketId parmi candidates pour select" },
    { tool: "continue_dossier", available: Boolean(panel && (panel.allowResume || panel.allowReanalysis || panel.allowInformation)),
      kinds: panel ? { resume: panel.allowResume, reanalyse: panel.allowReanalysis, information: panel.allowInformation } : null, unavailableReason: panel?.unavailableReason ?? null },
    { tool: "request_reinvestigation", available: actions.administratorVerifications, requires: "reason" },
    { tool: "reconcile_note", available: actions.administratorVerifications && actions.noteReceipt },
    { tool: "reconcile_effect", available: actions.administratorVerifications && (data.progress?.state === "uncertain"
      && (data.progress?.effects ?? []).filter(effect => effect.state !== "confirmed").length === 1
      // Historical: no live execution on the current message while an older one of the thread still blocks completion.
      || (!data.progress || ["confirmed", "refused"].includes(data.progress.state)) && actions.completionBlockers.includes("intake_effect")) },
    { tool: "reconcile_identification", available: actions.administratorVerifications },
  ];
}
const listDossiers = { name: "list_dossiers", title: "Lister les dossiers SAV", write: false,
  description: "Liste les dossiers de la console des nouveaux dossiers SAV (25 par page), avec les compteurs de chaque vue. Mêmes données et libellés que la console.",
  input: z.object({ view: viewSchema.default("processing"), search: z.string().max(120).optional(), page: z.number().int().min(1).max(10000).default(1),
    sort: z.enum(["newest", "oldest"]).default("newest") }).strict(),
  async run(_context: StudioMcpContext, input: { view: z.infer<typeof viewSchema>; search?: string; page: number; sort: "newest" | "oldest" }) {
    const data = await listIntakeConsole({ view: input.view, search: input.search, page: input.page, ...(input.sort === "oldest" ? { sort: "oldest" as const } : {}) });
    if (!data.installed) return refused("SAV_INTAKE_CONSOLE_NOT_INSTALLED", "La console des nouveaux dossiers n’est pas préparée.");
    const schedulerStopped = data.rows.some(row => row.blockedCause === "technical_wait") && intakeSchedulerStopped(await readSchedulerPulse());
    return done({ view: input.view, page: data.page, pages: data.pages, total: data.total, schedulerStopped,
      counts: { processing: data.counts.processing ?? 0, blocked: data.counts.blocked ?? 0, ...Object.fromEntries(Object.keys(savIntakeViewLabels).map(key => [key, data.counts[key] ?? 0])) },
      rows: data.rows.map(row => ({ threadId: row.threadId, messageId: row.messageId, subject: row.subject || "Nouvelle demande", fromEmail: row.fromEmail,
        receivedAt: row.receivedAt?.toISOString() ?? null, updatedAt: row.updatedAt?.toISOString() ?? null, version: row.version, view: row.view, status: row.status,
        blocked: Boolean(row.blockedCause), blockedCause: row.blockedCause,
        blockedSubCause: intakeBlockedSubCause(row), schedulerGroup: schedulerStopped && row.blockedCause === "technical_wait" ? INTAKE_SCHEDULER_STOPPED_LABEL : null,
        label: row.blockedCause ? intakeBlockedRowLabel(row) : row.retryAt ? intakeRetryLabel(row.retryAt) : intakeProjectionLabel(row.status, row.uncertainty),
        reason: row.reason ? intakeReasonLabel(row.reason) : null })) });
  } };
const getDossier = { name: "get_dossier", title: "Lire un dossier SAV", write: false,
  description: "Lit un dossier : état, verrous, décision courante, actions confirmées ou incertaines, dernier message (borné), jeton de version à renvoyer avec toute écriture, et smartTrace (administrateurs uniquement, null sinon) : chaque tour de l’agent SAV (besoins, recherches et fiches par rang, décision et motif de transfert, texte proposé, contrôles, contre-lecture, appels et coût) et les réponses confirmées.",
  input: z.object({ threadId: z.uuid() }).strict(),
  async run(context: StudioMcpContext, input: { threadId: string }) {
    const data = await readIntakeConsoleDetail(input.threadId);
    if (!data) return refused("SAV_INTAKE_DOSSIER_NOT_FOUND", "Dossier introuvable dans la console des nouveaux dossiers.");
    // smartTrace (admin only, it holds customer text; null otherwise): per V2 case of this thread, each smart turn (needs, searches and fiches by rank,
    // decision, texts, checks, counter-read, calls, cost) and the confirmed replies.
    return done({ ...intakeDossierSummary(data), availableActions: await intakeAvailableActions(data, context.staff),
      smartTrace: context.staff.role === "admin" ? await readSmartTracesForThread(input.threadId) : null });
  } };
const getDiagnostics = { name: "get_diagnostics", title: "Diagnostic technique d’un dossier", write: false,
  description: "Historique des analyses, tentatives, réveils, effets et derniers codes de refus. Réservé aux administrateurs, comme l’API de diagnostic.",
  input: z.object({ threadId: z.uuid() }).strict(),
  async run(context: StudioMcpContext, input: { threadId: string }) {
    // Same rule as GET /api/internal/sav/intake/[id]/diagnostics: role admin exactly.
    if (context.staff.role !== "admin") return refused("SAV_INTAKE_DIAGNOSTICS_FORBIDDEN", "Diagnostic réservé aux administrateurs.");
    const diagnostics = await readIntakeRunDiagnostics(input.threadId);
    return diagnostics ? done(diagnostics) : refused("SAV_INTAKE_DOSSIER_NOT_FOUND", "Aucun diagnostic pour ce dossier.");
  } };
const v2DailyReportTool = { name: "v2_daily_report", title: "Mesures quotidiennes V2", write: false,
  description: "Rapport agrégé administrateur sans contenu client. Cohorte créée dans [from, until), fenêtre obligatoire de 7 jours maximum ; reçus cumulés au relevé. 1000 dossiers maximum, 10000 entrées par historique additionnel, dépassement refusé. Délais médiane/p90 en secondes avec effectifs ; anomalies : identifiants de dossiers uniquement. Coûts en micro-USD, inconnus conservés null. Consulter limitations et couverture : aucune relecture CRM ou interprétation des textes clients.",
  input: v2DailyReportInput,
  async run(context: StudioMcpContext, input: z.infer<typeof v2DailyReportInput>) {
    if (context.staff.role !== "admin") return refused("SAV_V2_REPORT_FORBIDDEN", "Rapport V2 réservé aux administrateurs.");
    const report = await v2DailyReport(input);
    // SAV-242 (on only): customer mails still without any HubSpot action 2 h after reception, ids only, read now.
    return done(savIntakeNoSilentEndEnabled() ? { ...report, intakeWithoutHubspotAction: await countIntakeWithoutHubspotAction() } : report);
  } };
const v2ShadowReportTool = { name: "v2_shadow_report", title: "Rapport du shadow de l’agent SAV", write: false,
  description: "Rapport administrateur du mode shadow de l’agent SAV, sans contenu client. from/until : jours UTC AAAA-MM-JJ inclus, 7 jours maximum. summary : agrégat existant (issues, motifs d’arrêt et de transfert, refus serveur et contre-lecture, corrections, thèmes sans fiche, outils par statut, passes de décision, coûts en micro-USD, révisions). cases : un mail par ligne, du plus récent au plus ancien, 50 maximum (outcome filtre la liste seulement ; casesTotal et casesTruncated indiquent le reste) : identifiants internes (messageId, threadId pour get_dossier), jour, issue, motifs (reasons), raison de transfert, raison et compteurs de la note équipe, codes de refus serveur et de contre-lecture, thèmes manquants, fiches (id, version), passes de décision, appels d’outils avec statut, appels modèle, coût, révision. Jamais le texte du mail, l’objet, la réponse proposée, le texte de la note, une adresse ou un nom. itemsWithoutResult compte les mails réservés sans résultat (pending, failed). Lecture seule, lignes conservées 30 jours.",
  input: smartShadowReportInput,
  async run(context: StudioMcpContext, input: z.infer<typeof smartShadowReportInput>) {
    if (context.staff.role !== "admin") return refused("SAV_V2_SHADOW_REPORT_FORBIDDEN", "Rapport du shadow réservé aux administrateurs.");
    return done(await readSmartShadowReport(input));
  } };
const v2ShadowReplayReportTool = { name: "v2_shadow_replay_report", title: "Rejeu du shadow de l’agent SAV", write: false,
  description: "Rapport administrateur d’un rejeu borné du shadow (SAV_V2_SMART_SHADOW_REPLAY), AVEC contenu client comme smartTrace de get_dossier. replayId : identifiant du run. summary : mails rejoués, coût en micro-USD, issues v20 (rejeu) et v19 (shadow normal du même mail), transitions v19->v20, écartés par V1, révisions ; run : mails réservés et dépense du registre du rejeu. cases : un mail par ligne, du plus ancien reçu au plus récent, 10 par défaut, 20 maximum (offset, nextOffset ; outcome filtre la liste sur l’issue v20) : messageId, threadId pour get_dossier, et pour v19 puis v20 les codes du rapport shadow (issue, motifs, raison de transfert, raison et compteurs de la note, refus, fiches, outils, appels, coût, révision) et texts : replyProposed (réponse que le client aurait reçue), replyRefused (réponse refusée par les contrôles, jamais envoyée), teamNote (texte de la note équipe). Lecture seule.",
  input: smartReplayReportInput,
  async run(context: StudioMcpContext, input: z.infer<typeof smartReplayReportInput>) {
    // Customer text, like get_dossier's smartTrace: role admin exactly.
    if (context.staff.role !== "admin") return refused("SAV_V2_SHADOW_REPLAY_REPORT_FORBIDDEN", "Rejeu du shadow réservé aux administrateurs.");
    return done(await readSmartReplayReport(input));
  } };
const appTicketsReportInput = z.object({ mode: z.enum(["shadow", "live"]).default("shadow"), limit: z.number().int().min(1).max(100).default(50) }).strict();
const appTicketsReportTool = { name: "app_tickets_report", title: "Tickets créés depuis l’app", write: false,
  description: "Rapport administrateur des tickets HubSpot créés depuis l’app Limova sans mail (SAV-138, SAV_APP_TICKETS_MODE). mode : shadow (ce que l’agent aurait fait) ou live. pass : état de la dernière lecture régulière et de son curseur. counts : tickets par décision. tickets : les plus récents d’abord, 100 maximum : identifiant du ticket, décision (would_take, taken, team_category = facturation ou résiliation jamais touchée, ignored_*, handed_back, waiting, failed...), tentatives, source HubSpot (source_type), catégorie bloquée, réponse de l’entrée, dates. Jamais l’objet, la description, une adresse ou un nom. Lecture seule.",
  input: appTicketsReportInput,
  async run(context: StudioMcpContext, input: z.infer<typeof appTicketsReportInput>) {
    if (context.staff.role !== "admin") return refused("SAV_APP_TICKETS_REPORT_FORBIDDEN", "Rapport des tickets de l’app réservé aux administrateurs.");
    return done(await readSavAppTicketsReport(input));
  } };
const ownerHandoverReportInput = z.object({ limit: z.number().int().min(1).max(200).default(100) }).strict();
const ownerHandoverReportTool = { name: "owner_handover_report", title: "Attributions à l’Agent SAV ↔ dossiers", write: false,
  description: "Rapprochement administrateur (SAV-190) des tickets HubSpot attribués à l’Agent SAV et de leurs dossiers, 30 derniers jours plus tout ce qui reste ouvert, calculé depuis l’état réel. counts : lignes par issue. Issues : treated (pris par l’agent), waiting (en attente moins d’1 h active, avec sa cause : pause, droit, autorité, lecture), due (1 h active écoulée, ticket encore à Setup, remise pas encore demandée ; un ticket sans dossier reste ici et l’équipe le reprend à la main), team_requested (remise demandée, étape HubSpot pas encore confirmée), stage_todo / note_todo (remise lue dans le registre : étape « Nouveau » ou note pas encore confirmée ; une remise faute de prise n'écrit jamais l'étape sans sa note), human_takeover (une personne a pris le ticket avant l'écriture : rien d'écrit, jamais compté « fait »), team (remise confirmée, ou ticket repris par une personne), closed, in_progress, gap (écart : perdu, illisible par le relevé, étape refusée, dossier admis sans propriétaire Agent SAV). Temps actif = maintenant − attribution − pauses (historique des pauses), jamais stocké. withoutIssueOverOneHour : nombre de tickets due, ou en écart, remise demandée, étape ou note à faire depuis 1 h ou plus (critère de production). notTaken : compteurs séparés avec leurs motifs (waiting, due, stageTodo — y compris une remise demandée dont l'étape n'est pas encore en file —, noteTodo, done, humanTakeover) ; doit rester rare. coverage (LIMITE) : les attributions ouvertes viennent des marqueurs (webhook et relevé) ; une attribution manquée par les deux n'apparaît pas, donc un total nul ne prouve pas qu'aucune attribution n'a été perdue. rows : écarts d’abord, identifiant du ticket, source (assignment, handback, case, poll), issue, code, âge en heures ; 100 par défaut, 200 maximum. Jamais l’objet, le texte, une adresse ou un nom. Lecture seule.",
  input: ownerHandoverReportInput,
  async run(context: StudioMcpContext, input: z.infer<typeof ownerHandoverReportInput>) {
    if (context.staff.role !== "admin") return refused("SAV_OWNER_HANDOVER_REPORT_FORBIDDEN", "Rapprochement des attributions réservé aux administrateurs.");
    return done(await (await import("@/lib/sav/cases/owner-handover-report")).readOwnerHandoverReport(input));
  } };
const listV2CasesTool = {name: "list_v2_cases", title: "Inventaire des dossiers V2", write: false,
  description: "Inventaire V2 réservé aux administrateurs, sans contenu client. from/until : dates ISO inclusives de création du dossier, jusqu’à min(until, snapshotAt) ; state filtre uniquement l’affichage : processing, awaiting_customer, reply_sent, handed_to_team, failed, paused. 25 dossiers parcourus par défaut, 100 maximum. Réutiliser le curseur et les mêmes filtres : borne snapshotAt figée, insertions ultérieures exclues ; attendus reste le total du périmètre immuable. statesFilterApplied indique si le filtre d’état est appliqué ; filteredOut compte les dossiers masqués sur chaque page. Contrôlés = lignes listées + filteredOut cumulés ; continuer tant que nextCursor existe, même avec une page vide. Une suppression ou un commit tardif ajoutant un dossier antérieur à snapshotAt invalide le parcours (SAV_V2_INVENTORY_MEMBERSHIP_CHANGED) : relancer alors le parcours depuis le début, sans curseur. Valeurs relues par page. outcomes expose séparément mail, note et statut par exécution : confirmed exige une preuve du registre, uncertain impose une vérification, blocked/skipped donne un motif lisible. Un mail confirmé ne prouve ni la note ni le statut. hubspot est le résumé historique ; consulter outcomes pour les refus et incertitudes. Coûts en micro-USD ; usage inconnu conservé en réservé. Curseur keyset compact. questions compte séparément asked, answered et open, sans texte client. replyDelaySeconds mesure le délai jusqu’à la confirmation de l’envoi. Historiques limités à 1000 entrées par dossier (dépassement explicite), registres à 1000 et 1 Mio chacun (coûts inconnus au-delà).",
  input: v2InventoryInput,
  async run(context: StudioMcpContext, input: z.infer<typeof v2InventoryInput>) {
    if (context.staff.role !== "admin") return refused("SAV_V2_INVENTORY_FORBIDDEN", "Inventaire V2 réservé aux administrateurs.");
    const data = await listV2Cases(input), smart = await readSmartTraceSummaries(data.rows.map(row => row.caseId));
    // smart: the compact summary of the agent's turns (decision, handoff reason, fiches ids and titles, check codes, calls, cost), no customer text.
    return done({ ...data, rows: data.rows.map(row => ({ ...row, smart: smart.get(row.caseId) ?? null })) });
  } };
const getBudget = { name: "get_budget", title: "Budget IA de l’intake", write: false,
  description: "Plafond effectif, dépense confirmée, réservations et coûts incertains, glissant 30 jours et appels. Mêmes chiffres que la page Budget IA, réservée au propriétaire du budget. Lecture seule.",
  input: z.object({}).strict(),
  async run(context: StudioMcpContext) {
    const panel = await readIntakeBudgetPanel(() => intakeBudgetOwnerFor(context.user));
    return done(panel);
  } };
const whoami = { name: "whoami", title: "Identité Studio", write: false,
  description: "Le membre de l’équipe authentifié par ce jeton, avec son rôle Studio.",
  input: z.object({}).strict(),
  async run(context: StudioMcpContext) { return done({ email: context.staff.email, role: context.staff.role, name: context.staff.name }); } };

/** Read-only tools of this lot. Write tools (SAV-27 to SAV-30) register with write: true. */
export const studioMcpTools: StudioMcpTool[] = [whoami, listDossiers, listV2CasesTool, v2DailyReportTool, v2ShadowReportTool, v2ShadowReplayReportTool, appTicketsReportTool, ownerHandoverReportTool, getDossier, getDiagnostics, getBudget, studioMcpSavFlagsTool] as unknown as StudioMcpTool[];
