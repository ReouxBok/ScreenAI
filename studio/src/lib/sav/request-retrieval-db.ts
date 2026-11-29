import { selectCaseKnowledgePassages } from "./cases/investigation-prompt-compact";
import "server-only";
import { sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { embedTexts } from "@/lib/embeddings";
import { retrieveSavKnowledgeByRequest, savRetrievalCardSizeFixOn, savRetrievalTokens, SAV_RETRIEVAL_LIMITS, type SavRetrievalBackend, type SavRetrievalCandidate } from "./request-retrieval";
import { SAV_SEARCH_INDEX_PREFIX, SAV_SEARCH_INDEX_REVISION_KEY } from "./search-index-text";
import { savPreciseLexicalMatch } from "./smart-search-precision";
import { savCanonicalSupport } from "./knowledge-related";

function rowsOf(result: unknown): Record<string, unknown>[] {
  return Array.isArray(result) ? result : (result as { rows: Record<string, unknown>[] }).rows;
}

export const SAV_RETRIEVAL_EMBEDDING_DIMENSION = 768;
const RESOLUTION = sql`((version.metadata -> 'resolution') || jsonb_build_object(
          'prerequisites', COALESCE(version.metadata -> 'prerequisites', '[]'::jsonb),
          'expectedResult', COALESCE(version.metadata ->> 'expectedResult', ''),
          'troubleshooting', COALESCE(version.metadata ->> 'troubleshooting', '')
        ))`;
// Publishing another version must not renew the active version's proof.
const VERIFICATION = sql`CASE WHEN item.verified_at IS NULL THEN NULL ELSE
          COALESCE(version_review.verified_at, CASE
            WHEN item.published_version_id = activation.version_id THEN LEAST(item.verified_at, activation.activated_at)
            ELSE LEAST(item.verified_at, activation.activated_at, version.created_at)
          END) END`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** At most the scope's own bound of sources per exact read. */
export const SAV_RETRIEVAL_EXACT_READ_MAX = 200;
/** The per-part read envelope when SAV_RETRIEVAL_CARD_SIZE_FIX is on: the V2 compact read's own body bound. */
export const SAV_RETRIEVAL_CARD_READ_BYTES = 512_000;
const withinBudget = (queries: readonly string[], limit: number) =>
  queries.length <= SAV_RETRIEVAL_LIMITS.queriesPerAttempt && Number.isInteger(limit) && limit >= 1 && limit <= SAV_RETRIEVAL_LIMITS.candidatesPerQuery;
const validVectors = (queries: readonly string[], vectors: readonly (readonly number[])[]) =>
  vectors.length === queries.length && !vectors.some(vector => vector.length !== SAV_RETRIEVAL_EMBEDDING_DIMENSION || vector.some(value => !Number.isFinite(value)));
export type SavVectorSearchOptions = { canonicalSupport?: boolean; itemIds?: readonly string[] };

/**
 * The SAV knowledge index without any embedding call: the active revision, whether any SAV card is active, and the
 * vector + lexical search given query vectors obtained elsewhere. Same SQL, filters, language, revision and limits as
 * the V1 backend below, which is now a wrapper over it. V2 passes vectors it paid through its own budget gate.
 */
export function createSavKnowledgeVectorIndex(options: { locale?: string; audience?: "support" | "lead"; now?: Date; compact?: boolean; precision?: boolean } = {}) {
  const locale = options.locale ?? "fr-FR", audience = options.audience ?? "support", now = options.now ?? new Date();
  const db = requireDb();
  // SAV_RETRIEVAL_CARD_SIZE_FIX=on: a fiche's size is never a reason to leave it out; body and resolution are read up to
  // the compact read envelope and the retrieval meets the model-input bound by shortening text. Off: the legacy bound.
  const readBytes = savRetrievalCardSizeFixOn() ? SAV_RETRIEVAL_CARD_READ_BYTES : SAV_RETRIEVAL_LIMITS.sourceBytes;
  // V2 opt-in only. V1 retains the exact legacy SQL and mapping. Oversized raw
  // sources remain refused above this local read envelope; never cut mid-passage.
  const contentSql = options.compact
    ? sql`CASE WHEN octet_length(version.body_markdown) <= 512000 THEN version.body_markdown ELSE '' END`
    : sql`CASE WHEN octet_length(version.body_markdown) <= ${readBytes} THEN version.body_markdown ELSE '' END`;
  const project = (card: SavRetrievalCandidate, query: string): SavRetrievalCandidate => {
    if (!options.compact || !card.content || !card.resolution) return card;
    const excerpt = selectCaseKnowledgePassages(card.content, card.resolution, query, Math.max(0, 10_000 - new TextEncoder().encode(JSON.stringify(card.resolution)).length));
    // A complete source read within the SQL envelope is still usable when it
    // cannot fit the passage budget. Preserve it for the request-level preflight;
    // sourceTooLarge describes the source read, never the prompt envelope.
    return { ...card, content: excerpt ?? card.content, sourceTooLarge: false };
  };
  return {
    dimension: SAV_RETRIEVAL_EMBEDDING_DIMENSION,
    async readRevision() {
      const rows = rowsOf(await db.execute(options.precision ? sql`
        SELECT COALESCE((SELECT revision_id FROM active_knowledge WHERE singleton = true), 'kb_empty')
          || ':' || COALESCE((SELECT cursor FROM sav.sync_state WHERE key = ${SAV_SEARCH_INDEX_REVISION_KEY}), 'legacy') AS revision_id
      ` : sql`SELECT revision_id FROM active_knowledge WHERE singleton = true LIMIT 1`));
      return String(rows[0]?.revision_id ?? "kb_empty");
    },
    async available() {
      const availability = rowsOf(await db.execute(sql`SELECT EXISTS (
        SELECT 1 FROM content_items item
        JOIN sav_knowledge_activations activation ON activation.item_id = item.id
        JOIN content_chunks chunk ON chunk.item_id = item.id AND chunk.version_id = activation.version_id
        WHERE item.agent_key = 'sav' AND item.slug <> 'sav-master-playbook' AND item.type = 'article' AND item.status <> 'archived'
          AND item.ai_enabled = true AND item.published_version_id IS NOT NULL AND item.locale = ${locale}
      ) AS available`));
      return availability[0]?.available === true;
    },
    async searchByVectors(queries: readonly string[], embeddings: readonly (readonly number[])[], limit: number, searchOptions?: SavVectorSearchOptions): Promise<SavRetrievalCandidate[][]> {
      if (!withinBudget(queries, limit)) throw new Error("SAV_RETRIEVAL_DB_BUDGET");
      if (!validVectors(queries, embeddings)) throw new Error("SAV_RETRIEVAL_EMBEDDING_INVALID");
      const itemIds = searchOptions?.itemIds?.filter(id => UUID.test(id));
      if (itemIds && !itemIds.length) return queries.map(() => []);
      if (itemIds && itemIds.length > SAV_RETRIEVAL_LIMITS.sourcesPerRequest * 5) throw new Error("SAV_RETRIEVAL_DB_BUDGET");
      const canonicalSupport = searchOptions?.canonicalSupport;
      return Promise.all(queries.map(async (query, index) => {
        const vector = `[${embeddings[index].join(",")}]`;
        const terms = savRetrievalTokens(query).slice(0, 40);
        const fullTextQuery = terms.map(term => `"${term}"`).join(" OR ");
        const half = Math.ceil(limit / 2);
        const resolution = RESOLUTION, verification = VERIFICATION;
        const embedding = options.precision ? sql`COALESCE(
          CASE WHEN enriched.cursor::jsonb ->> 'title' = activation.title
            THEN (enriched.cursor::jsonb -> 'vectors' ->> chunk.ordinal::text)::vector END, chunk.embedding)` : sql`chunk.embedding`;
        const lexicalText = options.precision
          ? sql`activation.title || ' ' || COALESCE(version.metadata -> 'resolution' ->> 'symptoms', '')`
          : sql`activation.title || ' ' || chunk.heading || ' ' || chunk.content`;
        const response = await db.execute(sql`
          WITH scored AS (
            SELECT item.id, version.id AS "contentVersionId", activation.title AS title, item.slug AS source,
              ${contentSql} AS content,
              ${verification} AS "verifiedAt", item.locale,
              ${canonicalSupport ? sql`canonical.document #> '{supportContext,diagnosticQuestions}' AS "diagnosticQuestions",
                canonical.document -> 'relatedCards' AS "relatedCards",` : sql.empty()}
              CASE WHEN octet_length(${resolution}::text) <= ${readBytes} THEN ${resolution} ELSE NULL END AS resolution,
              (octet_length(version.body_markdown) > ${readBytes} OR octet_length(COALESCE(${resolution}::text, '')) > ${readBytes}) AS "sourceTooLarge",
              COALESCE(version.metadata -> 'resolution' ->> 'audience', 'support') AS audience,
              (1 - (${embedding} <=> ${vector}::vector))::float AS "semanticScore",
              ts_rank_cd(to_tsvector('french', ${lexicalText}), websearch_to_tsquery('french', ${fullTextQuery}))::float AS lexical
            FROM content_items item
            JOIN sav_knowledge_activations activation ON activation.item_id = item.id
            JOIN content_versions version ON version.id = activation.version_id AND version.item_id = item.id
            LEFT JOIN LATERAL (
              SELECT max(event.created_at) AS verified_at FROM review_events event
              WHERE event.version_id = version.id AND event.item_id = item.id
                AND event.action IN ('approved', 'emergency_published')
            ) version_review ON TRUE
            JOIN content_chunks chunk ON chunk.item_id = item.id AND chunk.version_id = activation.version_id
            ${options.precision ? sql`LEFT JOIN sav.sync_state enriched ON enriched.key = ${SAV_SEARCH_INDEX_PREFIX} || version.id::text` : sql.empty()}
            ${canonicalSupport ? sql`LEFT JOIN knowledge_projections projection ON projection.item_id = item.id
                AND projection.version_id = version.id AND projection.surface = 'sav'
              LEFT JOIN knowledge_family_revisions canonical ON canonical.id = projection.revision_id
                AND canonical.family_id = projection.family_id AND canonical.review_state = 'approved'` : sql.empty()}
            WHERE item.agent_key = 'sav' AND item.slug <> 'sav-master-playbook' AND item.type = 'article' AND item.status <> 'archived'
              ${itemIds ? sql`AND item.id IN (${sql.join(itemIds.map(id => sql`${id}::uuid`), sql`, `)})` : sql.empty()}
              AND item.ai_enabled = true AND item.published_version_id IS NOT NULL AND item.locale = ${locale}
              AND COALESCE(version.metadata -> 'resolution' ->> 'audience', 'support') = ${audience}
              AND ${verification} >= ${new Date(now.getTime() - 90 * 86_400_000).toISOString()}::timestamptz
              AND ${verification} <= ${now.toISOString()}::timestamptz
              AND item.verified_at <= ${now.toISOString()}::timestamptz
          ), cards AS (
            SELECT DISTINCT ON (id) * FROM scored ORDER BY id, "semanticScore" DESC NULLS LAST, lexical DESC
          ), semantic AS (
            SELECT * FROM cards ORDER BY "semanticScore" DESC NULLS LAST, id LIMIT ${half}
          ), lexical AS (
            SELECT * FROM cards WHERE lexical > 0 ORDER BY lexical DESC, id LIMIT ${half}
          )
          ${options.precision ? sql`SELECT *, false AS "lexicalRecall" FROM semantic
            UNION ALL SELECT *, true AS "lexicalRecall" FROM lexical WHERE id NOT IN (SELECT id FROM semantic) LIMIT ${limit}`
            : sql`SELECT * FROM semantic UNION SELECT * FROM lexical LIMIT ${limit}`}
        `);
        return rowsOf(response).flatMap((row): SavRetrievalCandidate[] => {
          const card: SavRetrievalCandidate = {
            id: String(row.id), contentVersionId: String(row.contentVersionId), title: String(row.title), source: String(row.source), content: String(row.content),
            verifiedAt: row.verifiedAt ? new Date(String(row.verifiedAt)).toISOString() : null,
            semanticScore: row.semanticScore !== null && row.semanticScore !== undefined && Number.isFinite(Number(row.semanticScore)) ? Number(row.semanticScore) : null,
            resolution: row.resolution && typeof row.resolution === "object" ? row.resolution as SavRetrievalCandidate["resolution"] : null,
            sourceTooLarge: row.sourceTooLarge === true,
            ...(canonicalSupport ? savCanonicalSupport({ diagnosticQuestions: row.diagnosticQuestions, relatedCards: row.relatedCards }) : {}),
            availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: String(row.locale), audience: String(row.audience) },
          };
          return row.lexicalRecall === true && !savPreciseLexicalMatch(query, card) ? [] : [project(card, queries.join(" "))];
        });
      }));
    },
    /**
     * Scope-first knowledge (11/11): these exact cards at their ACTIVE version, with the search's own filters (SAV article, published,
     * AI enabled, locale, audience, indexed, check date within 90 days), without any embedding. A pair whose version is not the active
     * one is absent: a stale version is never read. Validity (resolution, expiry) is still judged by the caller.
     */
    async readExact(refs: readonly { knowledgeId: string; contentVersionId: string }[]): Promise<SavRetrievalCandidate[]> {
      if (refs.length > SAV_RETRIEVAL_EXACT_READ_MAX) throw new Error("SAV_RETRIEVAL_DB_BUDGET");
      const wanted = refs.filter(ref => UUID.test(ref.knowledgeId) && UUID.test(ref.contentVersionId));
      if (!wanted.length) return [];
      const pairs = sql.join(wanted.map(ref => sql`(${ref.knowledgeId}::uuid, ${ref.contentVersionId}::uuid)`), sql`, `);
      const response = await db.execute(sql`
        SELECT item.id, version.id AS "contentVersionId", activation.title AS title, item.slug AS source,
          ${contentSql} AS content,
          ${VERIFICATION} AS "verifiedAt", item.locale,
          CASE WHEN octet_length(${RESOLUTION}::text) <= ${readBytes} THEN ${RESOLUTION} ELSE NULL END AS resolution,
          (octet_length(version.body_markdown) > ${readBytes} OR octet_length(COALESCE(${RESOLUTION}::text, '')) > ${readBytes}) AS "sourceTooLarge",
          COALESCE(version.metadata -> 'resolution' ->> 'audience', 'support') AS audience
        FROM content_items item
        JOIN sav_knowledge_activations activation ON activation.item_id = item.id
        JOIN content_versions version ON version.id = activation.version_id AND version.item_id = item.id
        LEFT JOIN LATERAL (
          SELECT max(event.created_at) AS verified_at FROM review_events event
          WHERE event.version_id = version.id AND event.item_id = item.id
            AND event.action IN ('approved', 'emergency_published')
        ) version_review ON TRUE
        WHERE (item.id, version.id) IN (VALUES ${pairs})
          AND EXISTS (SELECT 1 FROM content_chunks chunk WHERE chunk.item_id = item.id AND chunk.version_id = activation.version_id)
          AND item.agent_key = 'sav' AND item.slug <> 'sav-master-playbook' AND item.type = 'article' AND item.status <> 'archived'
          AND item.ai_enabled = true AND item.published_version_id IS NOT NULL AND item.locale = ${locale}
          AND COALESCE(version.metadata -> 'resolution' ->> 'audience', 'support') = ${audience}
          AND ${VERIFICATION} >= ${new Date(now.getTime() - 90 * 86_400_000).toISOString()}::timestamptz
          AND ${VERIFICATION} <= ${now.toISOString()}::timestamptz
          AND item.verified_at <= ${now.toISOString()}::timestamptz
      `);
      return rowsOf(response).map((row): SavRetrievalCandidate => project({
        id: String(row.id), contentVersionId: String(row.contentVersionId), title: String(row.title), source: String(row.source), content: String(row.content),
        verifiedAt: row.verifiedAt ? new Date(String(row.verifiedAt)).toISOString() : null, semanticScore: null,
        resolution: row.resolution && typeof row.resolution === "object" ? row.resolution as SavRetrievalCandidate["resolution"] : null,
        sourceTooLarge: row.sourceTooLarge === true,
        availability: { active: true, published: true, indexed: true, archived: false, aiEnabled: true, locale: String(row.locale), audience: String(row.audience) },
      }, String(row.title)));
    },
  };
}

/** SAV-only adapter. The installed extension's search API and ranking stay separate. */
export function createSavRequestRetrievalBackend(options: { locale?: string; audience?: "support" | "lead"; now?: Date } = {}): SavRetrievalBackend {
  const index = createSavKnowledgeVectorIndex(options);
  return {
    readRevision: () => index.readRevision(),
    async search(queries, limit) {
      if (!withinBudget(queries, limit)) throw new Error("SAV_RETRIEVAL_DB_BUDGET");
      if (!queries.length) return [];
      if (!(await index.available())) return queries.map(() => []);
      // One embedding batch for at most three independent requests.
      const embeddings = await embedTexts([...queries], "RETRIEVAL_QUERY", { scope: "sav" });
      if (!validVectors(queries, embeddings)) throw new Error("SAV_RETRIEVAL_EMBEDDING_INVALID");
      return index.searchByVectors(queries, embeddings, limit);
    },
  };
}

export async function searchSavKnowledgeByRequest(input: Parameters<typeof retrieveSavKnowledgeByRequest>[0]) {
  return retrieveSavKnowledgeByRequest(input, createSavRequestRetrievalBackend(input));
}

/**
 * Retrieval measurement (Ugo 21/11, read only): the catalogue of the SAV cards the search may return right now, with the SAME filters as
 * `searchByVectors` (SAV article, published, AI enabled, indexed, locale, audience, check date within 90 days), ids and titles only, no
 * embedding, no content. Used by the bench's « search only » mode to tell « the right card exists but was not found » from « no such card ».
 */
export async function listSavAdmissibleCards(options: { locale?: string; audience?: "support" | "lead"; now?: Date } = {}): Promise<{ id: string; title: string; slug: string }[]> {
  const locale = options.locale ?? "fr-FR", audience = options.audience ?? "support", now = options.now ?? new Date();
  const response = await requireDb().execute(sql`
    SELECT DISTINCT item.id, activation.title AS title, item.slug AS slug
    FROM content_items item
    JOIN sav_knowledge_activations activation ON activation.item_id = item.id
    JOIN content_versions version ON version.id = activation.version_id AND version.item_id = item.id
    LEFT JOIN LATERAL (
      SELECT max(event.created_at) AS verified_at FROM review_events event
      WHERE event.version_id = version.id AND event.item_id = item.id
        AND event.action IN ('approved', 'emergency_published')
    ) version_review ON TRUE
    WHERE EXISTS (SELECT 1 FROM content_chunks chunk WHERE chunk.item_id = item.id AND chunk.version_id = activation.version_id)
      AND item.agent_key = 'sav' AND item.slug <> 'sav-master-playbook' AND item.type = 'article' AND item.status <> 'archived'
      AND item.ai_enabled = true AND item.published_version_id IS NOT NULL AND item.locale = ${locale}
      AND COALESCE(version.metadata -> 'resolution' ->> 'audience', 'support') = ${audience}
      AND ${VERIFICATION} >= ${new Date(now.getTime() - 90 * 86_400_000).toISOString()}::timestamptz
      AND ${VERIFICATION} <= ${now.toISOString()}::timestamptz
      AND item.verified_at <= ${now.toISOString()}::timestamptz
    ORDER BY title
    LIMIT ${SAV_RETRIEVAL_EXACT_READ_MAX}
  `);
  return rowsOf(response).map(row => ({ id: String(row.id), title: String(row.title), slug: String(row.slug) }));
}
