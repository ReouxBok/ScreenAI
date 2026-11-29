import "server-only";

import { and, desc, eq, inArray, max, ne, sql } from "drizzle-orm";
import { requireDb } from "@/db";
import {
  activeKnowledge,
  auditLogs,
  categories,
  contentChunks,
  contentItems,
  contentVersions,
  knowledgeRevisions,
  activeOnboardingTemplate,
  onboardingTemplateVersions,
  reviewEvents,
  testCases,
  knowledgeFamilyRevisions,
  knowledgeProjections,
  savKnowledgeActivations,
} from "@/db/schema";
import { chunkMarkdown } from "./chunking";
import { parseContentInput } from "./content";
import { embedTexts } from "./embeddings";
import { assertKnowledgeUgoApproval, canReviewKnowledgeCandidate, requiresKnowledgeUgoApproval } from "./knowledge/contracts";
import { assertOnboardingPublicationSource } from "./knowledge/onboarding-import";
import { savSearchIndexText } from "./sav/search-index-text";
import { writeSavSearchIndex } from "./sav/search-index-store";
import { smartLiveSearchPrecisionOn } from "./sav/smart-search-precision";

function revisionId() {
  const now = new Date();
  const date = now.toISOString().slice(0, 10).replaceAll("-", "_");
  return `kb_${date}_${now.getTime().toString(36)}`;
}

function assertGeneralContentScope(item: { slug: string } | undefined) {
  if (item?.slug === "sav-master-playbook") throw new Error("SAV_PLAYBOOK_DEDICATED_WORKSPACE_REQUIRED");
}

export type WorkflowTransaction = Parameters<Parameters<ReturnType<typeof requireDb>["transaction"]>[0]>[0];
export async function saveDraft(rawInput: unknown, actorEmail: string, itemId?: string, transaction?: WorkflowTransaction) {
  const input = parseContentInput(rawInput);
  assertGeneralContentScope(input);
  const db = requireDb();
  const [category] = await (transaction ?? db).select().from(categories).where(eq(categories.slug, input.categorySlug)).limit(1);
  if (!category) throw new Error("CATEGORY_NOT_FOUND");

  const save = async (tx: WorkflowTransaction) => {
    let item: typeof contentItems.$inferSelect;
    if (itemId) {
      [item] = await tx.select().from(contentItems).where(eq(contentItems.id, itemId)).for("update");
      assertGeneralContentScope(item);
  if (!item) throw new Error("CONTENT_NOT_FOUND");
      const versionIds = [item.currentDraftVersionId, item.publishedVersionId].filter((id): id is string => Boolean(id));
      const versions = versionIds.length ? await tx.select().from(contentVersions).where(inArray(contentVersions.id, versionIds)) : [];
      const catalogueVersion = versions.find((version) => version.id === item.currentDraftVersionId && version.metadata.sourceMetadata?.importKind === "onboarding_catalog")
        ?? versions.find((version) => version.metadata.sourceMetadata?.importKind === "onboarding_catalog");
      if (catalogueVersion) {
        const source = catalogueVersion.metadata.sourceMetadata!;
        if (input.title !== source.sourceTitle) throw new Error("ONBOARDING_EXACT_TITLE_REQUIRED");
        if (input.type !== "article" || input.agentKey !== "sav" || input.visibility !== "charly_only") throw new Error("SAV_KNOWLEDGE_SCOPE_REQUIRED");
        const provenanceKeys = ["importKind", "canonicalFamilyId", "canonicalRevisionId", "sourceItemId", "sourceVersionId", "sourceTitle", "sourceHash", "approvedCandidateId"];
        if (provenanceKeys.some((key) => input.metadata.sourceMetadata?.[key] !== source[key])) throw new Error("KNOWLEDGE_PROVENANCE_REQUIRED");
      }
      [item] = await tx.update(contentItems).set({
        title: catalogueVersion && item.publishedVersionId ? item.title : input.title,
        summary: input.summary,
        categoryId: category.id,
        visibility: input.visibility,
        agentKey: input.agentKey,
        status: "draft",
        updatedAt: new Date(),
      }).where(eq(contentItems.id, itemId)).returning();
    } else {
      [item] = await tx.insert(contentItems).values({
        slug: input.slug,
        type: input.type,
        locale: input.locale,
        title: input.title,
        summary: input.summary,
        categoryId: category.id,
        visibility: input.visibility,
        ownerEmail: input.ownerEmail,
        agentKey: input.agentKey,
      }).returning();
    }

    const [{ nextVersion }] = await tx.select({ nextVersion: max(contentVersions.version) }).from(contentVersions).where(eq(contentVersions.itemId, item.id));
    const [version] = await tx.insert(contentVersions).values({
      itemId: item.id,
      version: (nextVersion ?? 0) + 1,
      bodyMarkdown: input.bodyMarkdown,
      metadata: input.metadata,
      changeNote: input.changeNote,
      authorEmail: actorEmail,
    }).returning();
    await tx.update(contentItems).set({ currentDraftVersionId: version.id }).where(eq(contentItems.id, item.id));
    await tx.insert(auditLogs).values({ actorEmail, action: "draft_saved", entityType: "content", entityId: item.id, technicalMetadata: { version: version.version } });
    return { item, version };
  };
  return transaction ? save(transaction) : db.transaction(save);
}

export async function submitForReview(itemId: string, actorEmail: string, comment: string) {
  const db = requireDb();
  const [item] = await db.select().from(contentItems).where(eq(contentItems.id, itemId)).limit(1);
  assertGeneralContentScope(item);
  if (!item?.currentDraftVersionId) throw new Error("DRAFT_NOT_FOUND");
  await db.transaction(async (tx) => {
    await tx.update(contentItems).set({ status: "in_review", updatedAt: new Date() }).where(eq(contentItems.id, itemId));
    await tx.insert(reviewEvents).values({ itemId, versionId: item.currentDraftVersionId, action: "submitted", actorEmail, comment });
  });
}

export async function rejectReview(itemId: string, actorEmail: string, comment: string) {
  if (comment.trim().length < 3) throw new Error("COMMENT_REQUIRED");
  const db = requireDb();
  const [item] = await db.select().from(contentItems).where(eq(contentItems.id, itemId)).limit(1);
  assertGeneralContentScope(item);
  if (!item?.currentDraftVersionId || item.status !== "in_review") throw new Error("CONTENT_NOT_IN_REVIEW");
  await db.transaction(async (tx) => {
    await tx.update(contentItems).set({ status: "draft", updatedAt: new Date() }).where(eq(contentItems.id, itemId));
    await tx.insert(reviewEvents).values({ itemId, versionId: item.currentDraftVersionId, action: "rejected", actorEmail, comment });
  });
}

async function prepareVersion(itemId: string, actorEmail: string, expectedVersionId?: string) {
  const db = requireDb();
  const [item] = await db.select().from(contentItems).where(eq(contentItems.id, itemId)).limit(1);
  assertGeneralContentScope(item);
  if (!item?.currentDraftVersionId) throw new Error("DRAFT_NOT_FOUND");
  const [version] = await db.select().from(contentVersions).where(eq(contentVersions.id, item.currentDraftVersionId)).limit(1);
  if (!version) throw new Error("VERSION_NOT_FOUND");
  if (requiresKnowledgeUgoApproval(item.agentKey, version.metadata)) assertKnowledgeUgoApproval(actorEmail);
  if (expectedVersionId && version.id !== expectedVersionId) throw new Error("KNOWLEDGE_REVIEW_STALE");
  if (item.type === "onboarding" && version.metadata.sourceMetadata?.needsRecording === true) throw new Error("KNOWLEDGE_RECORDING_REQUIRED");
  if (item.agentKey === "sav" && version.metadata.sourceMetadata?.canonicalRevisionId) {
    const revisionId = String(version.metadata.sourceMetadata.canonicalRevisionId);
    const [approved] = await db.select({ revision: knowledgeFamilyRevisions }).from(knowledgeProjections)
      .innerJoin(knowledgeFamilyRevisions, eq(knowledgeFamilyRevisions.id, knowledgeProjections.revisionId))
      .where(and(eq(knowledgeProjections.itemId, itemId), eq(knowledgeProjections.versionId, version.id), eq(knowledgeProjections.surface, "sav"), eq(knowledgeProjections.revisionId, revisionId), eq(knowledgeFamilyRevisions.reviewState, "approved"))).limit(1);
    if (!approved || !canReviewKnowledgeCandidate(approved.revision.reviewedBy ?? "", "sav")) throw new Error("KNOWLEDGE_CANONICAL_APPROVAL_REQUIRED");
    if (approved.revision.document.steps.some((step) => step.variants.length)) throw new Error("KNOWLEDGE_VARIANT_CONTEXT_REQUIRED");
    if (approved.revision.document.validUntil && approved.revision.document.validUntil < new Date().toISOString().slice(0, 10)) throw new Error("KNOWLEDGE_EXPIRED");
  }
  await assertOnboardingPublicationSource(version.metadata);
  const { assertWorkspacePublicationSource } = await import("./knowledge/proposals");
  await assertWorkspacePublicationSource(version.metadata);
  const publicationTitle = version.metadata.sourceMetadata?.importKind === "onboarding_catalog" ? String(version.metadata.sourceMetadata.sourceTitle) : typeof version.metadata.sourceMetadata?.knowledgeTitle === "string" ? version.metadata.sourceMetadata.knowledgeTitle : item.title;
  const chunks = chunkMarkdown(version.bodyMarkdown);
  if (!chunks.length) throw new Error("EMPTY_CHUNKS");
  const intents = "intents" in version.metadata ? version.metadata.intents : version.metadata.proposalSignals;
  const limovaPaths = "limovaPaths" in version.metadata ? version.metadata.limovaPaths : version.metadata.expectedPages;
  const embeddings = await embedTexts(
    chunks.map((chunk) => `${publicationTitle}\n${chunk.heading}\n${chunk.content}`),
    "RETRIEVAL_DOCUMENT",
    { scope: item.agentKey === "sav" ? "sav" : "extension" },
  );

  const candidateTests = await db.select().from(testCases).where(and(eq(testCases.expectedItemId, itemId), eq(testCases.enabled, true)));
  const normalized = `${item.title} ${item.summary} ${version.bodyMarkdown}`.toLocaleLowerCase("fr");
  const failed = candidateTests.filter((test) => {
    const terms = test.query.toLocaleLowerCase("fr").match(/[\p{L}\p{N}]{4,}/gu) ?? [];
    return terms.length > 0 && !terms.some((term) => normalized.includes(term));
  });
  if (failed.length) throw new Error(`QUALITY_TESTS_FAILED:${failed.map((test) => test.id).join(",")}`);
  const savSearchVectors = item.agentKey === "sav" && item.type === "article" && smartLiveSearchPrecisionOn()
    ? await embedTexts(chunks.map(chunk => savSearchIndexText(publicationTitle, chunk, "intents" in version.metadata ? version.metadata : undefined)), "RETRIEVAL_DOCUMENT", { scope: "sav" })
    : null;
  return { item, version, chunks, embeddings, intents, limovaPaths, publicationTitle, savSearchVectors };
}

export async function publish(itemId: string, actorEmail: string, options: { emergency?: boolean; reason?: string; expectedVersionId?: string } = {}) {
  const prepared = await prepareVersion(itemId, actorEmail, options.expectedVersionId);
  if (options.emergency && (!options.reason || options.reason.trim().length < 10)) throw new Error("EMERGENCY_REASON_REQUIRED");
  if (!options.emergency && prepared.item.status !== "in_review") throw new Error("CONTENT_NOT_IN_REVIEW");
  const db = requireDb();
  const revision = revisionId();

  await db.transaction(async (tx) => {
    await assertOnboardingPublicationSource(prepared.version.metadata, tx, true);
    const { assertWorkspacePublicationSource } = await import("./knowledge/proposals");
    await assertWorkspacePublicationSource(prepared.version.metadata, tx, true);
    const [current] = await tx.select().from(contentItems).where(eq(contentItems.id, itemId)).for("update");
    if (!current || current.currentDraftVersionId !== prepared.version.id || (!options.emergency && current.status !== "in_review")) throw new Error("KNOWLEDGE_REVIEW_STALE");
    await tx.delete(contentChunks).where(eq(contentChunks.versionId, prepared.version.id));
    await tx.insert(contentChunks).values(prepared.chunks.map((chunk, index) => ({
      itemId,
      versionId: prepared.version.id,
      ordinal: chunk.ordinal,
      heading: chunk.heading,
      content: chunk.content,
      intents: prepared.intents,
      limovaPaths: prepared.limovaPaths,
      embedding: prepared.embeddings[index],
    })));
    if (prepared.savSearchVectors) {
      if (current.agentKey !== "sav" || current.type !== "article") throw new Error("KNOWLEDGE_REVIEW_STALE");
      await writeSavSearchIndex(tx, { versionId: prepared.version.id, title: prepared.publicationTitle, chunks: prepared.chunks, vectors: prepared.savSearchVectors });
    }
    await tx.update(contentItems).set({
      title: prepared.publicationTitle,
      publishedVersionId: prepared.version.id,
      status: "published",
      verifiedAt: new Date(),
      updatedAt: new Date(),
    }).where(eq(contentItems.id, itemId));
    await tx.insert(knowledgeRevisions).values({ id: revision, actorEmail });
    await tx.insert(activeKnowledge).values({ singleton: true, revisionId: revision }).onConflictDoUpdate({
      target: activeKnowledge.singleton,
      set: { revisionId: revision, updatedAt: new Date() },
    });
    await tx.insert(reviewEvents).values({
      itemId,
      versionId: prepared.version.id,
      action: options.emergency ? "emergency_published" : "approved",
      actorEmail,
      comment: options.reason ?? "Publication validée",
    });
    await tx.insert(auditLogs).values({ actorEmail, action: "published", entityType: "content", entityId: itemId, technicalMetadata: { revision, versionId: prepared.version.id, previousPublishedVersionId: current.publishedVersionId, canonicalRevisionId: prepared.version.metadata.sourceMetadata?.canonicalRevisionId ? String(prepared.version.metadata.sourceMetadata.canonicalRevisionId) : null } });
  });
  return { revision };
}

export async function rollback(itemId: string, versionId: string, actorEmail: string, reason: string) {
  if (reason.trim().length < 10) throw new Error("ROLLBACK_REASON_REQUIRED");
  const db = requireDb();
  const [item] = await db.select().from(contentItems).where(eq(contentItems.id, itemId)).limit(1);
  assertGeneralContentScope(item);
  if (!item) throw new Error("CONTENT_NOT_FOUND");
  const [version] = await db.select().from(contentVersions).where(and(eq(contentVersions.id, versionId), eq(contentVersions.itemId, itemId))).limit(1);
  if (!version) throw new Error("VERSION_NOT_FOUND");
  if (item.agentKey === "sav" || requiresKnowledgeUgoApproval(item.agentKey, version.metadata)) assertKnowledgeUgoApproval(actorEmail);
  // Restoring an old version must not bypass approval on a current SAV projection.
  if (item.currentDraftVersionId) {
    const [current] = await db.select().from(contentVersions).where(eq(contentVersions.id, item.currentDraftVersionId)).limit(1);
    if (requiresKnowledgeUgoApproval(item.agentKey, current?.metadata)) assertKnowledgeUgoApproval(actorEmail);
  }
  const [indexed] = await db.select({ id: contentChunks.id }).from(contentChunks).where(eq(contentChunks.versionId, versionId)).limit(1);
  if (!indexed) throw new Error("VERSION_NOT_INDEXED");
  const revision = revisionId();
  await db.transaction(async (tx) => {
    await assertOnboardingPublicationSource(version.metadata, tx, true);
    const { assertWorkspacePublicationSource } = await import("./knowledge/proposals");
    await assertWorkspacePublicationSource(version.metadata, tx, true, true);
    await tx.select().from(contentItems).where(eq(contentItems.id, itemId)).for("update");
    const [previousActive] = await tx.select().from(savKnowledgeActivations).where(eq(savKnowledgeActivations.itemId, itemId));
    await tx.update(contentItems).set({ currentDraftVersionId: version.id, publishedVersionId: version.id, status: "published", ...(version.metadata.sourceMetadata?.importKind === "onboarding_catalog" ? { title: String(version.metadata.sourceMetadata.sourceTitle) } : typeof version.metadata.sourceMetadata?.knowledgeTitle === "string" ? { title: version.metadata.sourceMetadata.knowledgeTitle } : {}), updatedAt: new Date() }).where(eq(contentItems.id, itemId));
    await tx.insert(knowledgeRevisions).values({ id: revision, actorEmail });
    await tx.insert(activeKnowledge).values({ singleton: true, revisionId: revision }).onConflictDoUpdate({ target: activeKnowledge.singleton, set: { revisionId: revision, updatedAt: new Date() } });
    await tx.insert(reviewEvents).values({ itemId, versionId, action: "rolled_back", actorEmail, comment: reason });
    await tx.insert(auditLogs).values({ actorEmail, action: "rolled_back", entityType: "content", entityId: itemId, technicalMetadata: { revision, version: version.version, versionId: version.id, previousActiveVersionId: previousActive?.versionId ?? null } });
  });
  return { revision };
}

export async function archiveContent(itemId: string, actorEmail: string, reason: string) {
  if (reason.trim().length < 3) throw new Error("ARCHIVE_REASON_REQUIRED");
  const db = requireDb();
  const revision = revisionId();
  await db.transaction(async (tx) => {
    const [retained] = await tx.select().from(contentItems).where(eq(contentItems.id, itemId)).for("update");
    assertGeneralContentScope(retained);
    const [item] = await tx.update(contentItems).set({ status: "archived", updatedAt: new Date() }).where(eq(contentItems.id, itemId)).returning();
    assertGeneralContentScope(item);
  if (!item) throw new Error("CONTENT_NOT_FOUND");
    await tx.insert(knowledgeRevisions).values({ id: revision, actorEmail });
    await tx.insert(activeKnowledge).values({ singleton: true, revisionId: revision }).onConflictDoUpdate({ target: activeKnowledge.singleton, set: { revisionId: revision, updatedAt: new Date() } });
    await tx.insert(reviewEvents).values({ itemId, versionId: item.publishedVersionId, action: "archived", actorEmail, comment: reason });
  });
}

export async function deleteContent(itemId: string, actorEmail: string) {
  const db = requireDb();
  const revision = revisionId();
  return db.transaction(async (tx) => {
    const [item] = await tx.select().from(contentItems).where(eq(contentItems.id, itemId)).limit(1);
    assertGeneralContentScope(item);
  if (!item) throw new Error("CONTENT_NOT_FOUND");

    // The template stores content ids inside versioned JSON. Protect both the
    // active draft and active published template from dangling references.
    const [templateState] = await tx.select().from(activeOnboardingTemplate)
      .where(eq(activeOnboardingTemplate.singleton, true)).limit(1);
    const activeVersionIds = [templateState?.draftVersionId, templateState?.publishedVersionId]
      .filter((id): id is string => Boolean(id));
    if (activeVersionIds.length) {
      const activeVersions = await tx.select({ definition: onboardingTemplateVersions.definition })
        .from(onboardingTemplateVersions)
        .where(inArray(onboardingTemplateVersions.id, activeVersionIds));
      const isReferenced = activeVersions.some(({ definition }) =>
        definition.nodes.some((node) => node.contentItemId === itemId)
      );
      if (isReferenced) throw new Error("CONTENT_USED_IN_ONBOARDING_TEMPLATE");
    }

    await tx.insert(auditLogs).values({
      actorEmail,
      action: "content_deleted",
      entityType: "content",
      entityId: itemId,
      technicalMetadata: { previousStatus: item.status, versioned: Boolean(item.currentDraftVersionId) },
    });
    await tx.delete(contentItems).where(eq(contentItems.id, itemId));
    await tx.insert(knowledgeRevisions).values({ id: revision, actorEmail });
    await tx.insert(activeKnowledge).values({ singleton: true, revisionId: revision }).onConflictDoUpdate({
      target: activeKnowledge.singleton,
      set: { revisionId: revision, updatedAt: new Date() },
    });
    return { item, revision };
  });
}

export async function setContentAiEnabled(itemId: string, enabled: boolean, actorEmail: string, activation?: { expectedPublishedVersionId: string; expectedActiveVersionId: string | null }) {
  const [scope] = await requireDb().select().from(contentItems).where(eq(contentItems.id, itemId));
  assertGeneralContentScope(scope);
  if (scope?.agentKey === "sav") {
    assertKnowledgeUgoApproval(actorEmail);
    if (enabled) {
      if (!scope.publishedVersionId) throw new Error("ONBOARDING_PUBLICATION_REQUIRED");
      if (!activation) throw new Error("KNOWLEDGE_EXPLICIT_VERSION_ACTIVATION_REQUIRED");
      const { activateSavKnowledgeVersion } = await import("./knowledge/activation");
      await activateSavKnowledgeVersion({ itemId, ...activation }, actorEmail);
      const [activated] = await requireDb().select().from(contentItems).where(eq(contentItems.id, itemId));
      return activated;
    }
  }
  const db = requireDb();
  const revision = revisionId();
  return db.transaction(async (tx) => {
    if (enabled) {
      const [current] = await tx.select().from(contentItems).where(eq(contentItems.id, itemId));
      if (!current) throw new Error("CONTENT_NOT_FOUND");
      const ids = [current.publishedVersionId, current.currentDraftVersionId].filter((id): id is string => Boolean(id));
      const versions = ids.length ? await tx.select().from(contentVersions).where(inArray(contentVersions.id, ids)) : [];
      const catalogue = versions.filter((version) => version.metadata.sourceMetadata?.importKind === "onboarding_catalog");
      if (current.agentKey === "sav" || catalogue.length) assertKnowledgeUgoApproval(actorEmail);
      if (catalogue.length) {
        if (!current.publishedVersionId) throw new Error("ONBOARDING_PUBLICATION_REQUIRED");
        for (const version of catalogue) await assertOnboardingPublicationSource(version.metadata, tx, true);
      }
    }
    const [item] = await tx.update(contentItems).set({ aiEnabled: enabled, updatedAt: new Date() })
      .where(eq(contentItems.id, itemId)).returning();
    assertGeneralContentScope(item);
  if (!item) throw new Error("CONTENT_NOT_FOUND");
    await tx.insert(auditLogs).values({
      actorEmail,
      action: enabled ? "ai_content_enabled" : "ai_content_disabled",
      entityType: "content",
      entityId: itemId,
      technicalMetadata: { inProduction: Boolean(item.publishedVersionId) },
    });
    if (item.publishedVersionId) {
      await tx.insert(knowledgeRevisions).values({ id: revision, actorEmail });
      await tx.insert(activeKnowledge).values({ singleton: true, revisionId: revision }).onConflictDoUpdate({
        target: activeKnowledge.singleton,
        set: { revisionId: revision, updatedAt: new Date() },
      });
    }
    return item;
  });
}

export async function listContent() {
  const db = requireDb();
  return db.select({
    item: contentItems,
    savActiveVersionId: savKnowledgeActivations.versionId,
    category: categories,
    metadata: contentVersions.metadata,
    stale: sql<boolean>`${contentItems.verifiedAt} IS NULL OR ${contentItems.verifiedAt} < now() - interval '90 days'`,
  }).from(contentItems)
    .leftJoin(savKnowledgeActivations, eq(savKnowledgeActivations.itemId, contentItems.id))
    .leftJoin(categories, eq(contentItems.categoryId, categories.id))
    .leftJoin(contentVersions, eq(contentItems.currentDraftVersionId, contentVersions.id))
    .where(ne(contentItems.slug, "sav-master-playbook"))
    .orderBy(desc(contentItems.updatedAt));
}

export async function getContentDetail(itemId: string) {
  const db = requireDb();
  const [item] = await db.select().from(contentItems).where(eq(contentItems.id, itemId)).limit(1);
  if (!item) return null;
  const versions = await db.select().from(contentVersions).where(eq(contentVersions.itemId, itemId)).orderBy(desc(contentVersions.version));
  const [category] = item.categoryId ? await db.select().from(categories).where(eq(categories.id, item.categoryId)).limit(1) : [];
  return { item, versions, category };
}

export async function ensureCategories() {
  const { CATEGORIES } = await import("./content");
  const db = requireDb();
  await db.insert(categories).values(CATEGORIES.map(([slug, label], position) => ({ slug, label, position }))).onConflictDoNothing();
}
