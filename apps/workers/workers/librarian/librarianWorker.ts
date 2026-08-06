import { and, eq, inArray, sql } from "drizzle-orm";
import { workerStatsCounter } from "metrics";
import { buildImpersonatingTRPCClient } from "trpc";
import { withWorkerEventLog, withWorkerTracing } from "workerTracing";

import type { ZLibrarianRequest } from "@karakeep/shared-server";
import { db } from "@karakeep/db";
import {
  bookmarkLists,
  bookmarkRelations_,
  bookmarks,
  bookmarksInLists,
  collectionProposals,
  githubRepos,
  librarianClassifications,
  listSuppressions,
} from "@karakeep/db/schema";
import {
  addLogFields,
  GithubEnrichmentQueue,
  LibrarianQueue,
  triggerSearchReindex,
  zLibrarianRequestSchema,
} from "@karakeep/shared-server";
import serverConfig from "@karakeep/shared/config";
import { InferenceClientFactory } from "@karakeep/shared/inference";
import logger from "@karakeep/shared/logger";
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";
import { DequeuedJob, getQueueClient } from "@karakeep/shared/queueing";
import { Bookmark } from "@karakeep/trpc/models/bookmarks";

import {
  buildClassifyPrompt,
  buildCollectionPaths,
  CollectionPath,
  LibrarianClassification,
  resolveCollectionPath,
  zLibrarianClassificationSchema,
} from "./classifyPrompt";
import { extractResourceUrls, normalizeGithubUrl } from "./extractResources";

const MAX_CLASSIFY_CONTENT_EXCERPT = 3000;
const MAX_README_PROMPT_EXCERPT = 2000;

export class LibrarianWorker {
  static async build() {
    logger.info("Starting librarian worker ...");
    const worker = (await getQueueClient()).createRunner<ZLibrarianRequest>(
      LibrarianQueue,
      {
        run: withWorkerTracing(
          "librarianWorker.run",
          withWorkerEventLog("librarianWorker.run", runLibrarian),
        ),
        onComplete: async (job) => {
          workerStatsCounter.labels("librarian", "completed").inc();
          logger.info(`[librarian][${job.id}] Completed successfully`);
        },
        onError: async (job) => {
          workerStatsCounter.labels("librarian", "failed").inc();
          logger.error(
            `[librarian][${job.id}] librarian job failed: ${job.error}\n${job.error.stack}`,
          );
          if (job.numRetriesLeft == 0) {
            workerStatsCounter.labels("librarian", "failed_permanent").inc();
            if (job.data?.type === "classify") {
              await attemptMarkClassificationStatus(
                job.data.bookmarkId,
                "failure",
              );
            }
          }
        },
      },
      {
        concurrency: serverConfig.librarian.numWorkers,
        pollIntervalMs: 1000,
        timeoutSecs: serverConfig.librarian.jobTimeoutSec,
        validator: zLibrarianRequestSchema,
      },
    );
    return worker;
  }
}

async function attemptMarkClassificationStatus(
  bookmarkId: string,
  status: "failure" | "success",
) {
  try {
    await db
      .insert(librarianClassifications)
      .values({ bookmarkId, status })
      .onConflictDoUpdate({
        target: librarianClassifications.bookmarkId,
        set: { status },
      });
  } catch (e) {
    logger.error(
      `[librarian] Failed to mark classification status for ${bookmarkId}: ${e}`,
    );
  }
}

async function fetchBookmark(bookmarkId: string) {
  return await db.query.bookmarks.findFirst({
    where: eq(bookmarks.id, bookmarkId),
    with: {
      link: true,
      text: true,
      asset: true,
    },
  });
}

async function runLibrarian(job: DequeuedJob<ZLibrarianRequest>) {
  const { bookmarkId, type } = job.data;
  addLogFields<"librarianWorker.run">({
    "bookmark.id": bookmarkId,
    "librarian.mode": type,
  });
  if (!serverConfig.librarian.enabled) {
    logger.debug(`[librarian][${job.id}] Librarian disabled, skipping`);
    return;
  }
  switch (type) {
    case "extract":
      return runExtract(job, bookmarkId);
    case "classify":
      return runClassify(job, bookmarkId);
  }
}

async function runExtract(
  job: DequeuedJob<ZLibrarianRequest>,
  bookmarkId: string,
) {
  const bookmark = await fetchBookmark(bookmarkId);
  if (!bookmark) {
    logger.warn(`[librarian][${job.id}] Bookmark ${bookmarkId} not found`);
    return;
  }
  const enqueueOpts = { priority: job.priority, groupId: bookmark.userId };

  // If this bookmark is itself an extracted resource (target of a mentions
  // edge), do not extract from it: one level of extraction only, so a saved
  // post can never fan out into a recursive crawl of the whole web.
  const isResource = await db.query.bookmarkRelations_.findFirst({
    where: eq(bookmarkRelations_.targetId, bookmarkId),
  });

  // GitHub routing applies to the bookmark itself regardless of provenance
  // (a directly-shared repo link should be enriched too).
  const selfGithub = bookmark.link
    ? normalizeGithubUrl(bookmark.link.url)
    : null;
  let githubCount = 0;
  if (selfGithub) {
    await GithubEnrichmentQueue.enqueue(
      { bookmarkId, owner: selfGithub.owner, repo: selfGithub.repo },
      {
        ...enqueueOpts,
        idempotencyKey: `gh:${bookmarkId}`,
      },
    );
    githubCount++;
    // The GitHub worker chains classify after enrichment so the LLM sees the
    // repo metadata; don't double-classify here.
  }

  let extractedCount = 0;
  if (!isResource) {
    const htmlContent = bookmark.link
      ? await Bookmark.getBookmarkHtmlContent(bookmark.link, bookmark.userId)
      : null;
    const urls = extractResourceUrls({
      sourceUrl: bookmark.link?.url ?? bookmark.text?.sourceUrl,
      htmlContent,
      description: bookmark.link?.description,
      text: bookmark.text?.text,
      maxResources: serverConfig.librarian.maxResourcesPerSource,
    });

    if (urls.length > 0) {
      const trpcClient = await buildImpersonatingTRPCClient(bookmark.userId);
      for (const url of urls) {
        try {
          const created = await trpcClient.bookmarks.createBookmark({
            type: BookmarkTypes.LINK,
            url,
            source: "api",
          });
          await db
            .insert(bookmarkRelations_)
            .values({
              sourceId: bookmarkId,
              targetId: created.id,
              relationType: "mentions",
              createdBy: "ai",
            })
            .onConflictDoNothing();
          extractedCount++;
          // Resource GitHub URLs are routed when the resource's own crawl
          // completes and its extract job runs (selfGithub branch above), but
          // dedup hits never re-crawl — enqueue directly for those.
          const gh = normalizeGithubUrl(url);
          if (gh && created.alreadyExists) {
            await GithubEnrichmentQueue.enqueue(
              { bookmarkId: created.id, owner: gh.owner, repo: gh.repo },
              { ...enqueueOpts, idempotencyKey: `gh:${created.id}` },
            );
            githubCount++;
          }
        } catch (e) {
          // One bad resource must not sink the batch (nor block the source's
          // classification below).
          logger.warn(
            `[librarian][${job.id}] Failed to save resource ${url}: ${e}`,
          );
        }
      }
    }
  }

  addLogFields<"librarianWorker.run">({
    "librarian.extracted_count": extractedCount,
    "librarian.github_count": githubCount,
  });

  // Classify the source itself (unless the GitHub worker will chain it).
  if (!selfGithub) {
    await LibrarianQueue.enqueue(
      { type: "classify", bookmarkId },
      { ...enqueueOpts, idempotencyKey: `classify:${bookmarkId}` },
    );
  }
}

async function runClassify(
  job: DequeuedJob<ZLibrarianRequest>,
  bookmarkId: string,
) {
  const bookmark = await fetchBookmark(bookmarkId);
  if (!bookmark) {
    logger.warn(`[librarian][${job.id}] Bookmark ${bookmarkId} not found`);
    return;
  }

  const inferenceClient = InferenceClientFactory.build();
  if (!inferenceClient) {
    logger.info(
      `[librarian][${job.id}] No inference client configured, skipping classification`,
    );
    await attemptMarkClassificationStatus(bookmarkId, "failure");
    return;
  }

  const listRows = await db
    .select({
      id: bookmarkLists.id,
      name: bookmarkLists.name,
      description: bookmarkLists.description,
      parentId: bookmarkLists.parentId,
      type: bookmarkLists.type,
    })
    .from(bookmarkLists)
    .where(eq(bookmarkLists.userId, bookmark.userId));
  const collectionPaths = buildCollectionPaths(listRows);

  const github = await db.query.githubRepos.findFirst({
    where: eq(githubRepos.bookmarkId, bookmarkId),
  });

  const contentExcerpt = await getContentExcerpt(bookmark);
  const prompt = buildClassifyPrompt({
    title: bookmark.title ?? bookmark.link?.title ?? null,
    url: bookmark.link?.url ?? bookmark.text?.sourceUrl ?? null,
    sourceDomain: hostnameOf(
      bookmark.link?.url ?? bookmark.text?.sourceUrl ?? null,
    ),
    description: bookmark.link?.description ?? null,
    contentExcerpt,
    github: github
      ? {
          owner: github.owner,
          repo: github.repo,
          description: github.description,
          primaryLanguage: github.primaryLanguage,
          topics: github.topics,
          stars: github.stars,
          archived: github.archived,
          readmeExcerpt: github.readmeExcerpt
            ? github.readmeExcerpt.substring(0, MAX_README_PROMPT_EXCERPT)
            : null,
        }
      : null,
    collections: collectionPaths,
  });

  const response = await inferenceClient.inferFromText(prompt, {
    schema: zLibrarianClassificationSchema,
    abortSignal: job.abortSignal,
  });
  const parsed = zLibrarianClassificationSchema.parse(
    parseJsonResponse(response.response),
  );

  const { assigned, suppressed } = await applyClassification(
    bookmark.userId,
    bookmarkId,
    parsed,
    collectionPaths,
  );

  addLogFields<"librarianWorker.run">({
    "librarian.collections_assigned": assigned,
    "librarian.collections_suppressed": suppressed,
    "librarian.proposal": parsed.newCollectionProposal?.name,
  });

  await triggerSearchReindex(bookmarkId, {
    priority: job.priority,
    groupId: bookmark.userId,
  });
}

function parseJsonResponse(response: string): unknown {
  const trimmed = response.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some models wrap JSON in markdown fences despite instructions.
    const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
    if (fence) {
      return JSON.parse(fence[1].trim());
    }
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.substring(start, end + 1));
    }
    throw new Error("LLM response is not parseable JSON");
  }
}

function hostnameOf(url: string | null): string | null {
  if (!url) {
    return null;
  }
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

async function getContentExcerpt(
  bookmark: NonNullable<Awaited<ReturnType<typeof fetchBookmark>>>,
): Promise<string | null> {
  let raw: string | null = null;
  if (bookmark.link) {
    raw = await Bookmark.getBookmarkPlainTextContent(
      bookmark.link,
      bookmark.userId,
    );
  } else if (bookmark.text) {
    raw = bookmark.text.text;
  } else if (bookmark.asset) {
    raw = bookmark.asset.content;
  }
  if (!raw) {
    return null;
  }
  const normalized = raw.replace(/\s+/g, " ").trim();
  return normalized
    ? normalized.substring(0, MAX_CLASSIFY_CONTENT_EXCERPT)
    : null;
}

const INTENT_LIST_NAMES: Record<string, string> = {
  try_later: "Try Later",
  read_later: "Read Later",
  watch_later: "Watch Later",
  reference: "Reference",
};

async function applyClassification(
  userId: string,
  bookmarkId: string,
  parsed: LibrarianClassification,
  collectionPaths: CollectionPath[],
): Promise<{ assigned: number; suppressed: number }> {
  // Resolve wanted collection paths (+ the intent list) to list ids.
  const wantedPaths = [...parsed.collections];
  if (parsed.intent !== "none") {
    wantedPaths.push(INTENT_LIST_NAMES[parsed.intent]);
  }
  const resolved = new Map<string, CollectionPath>();
  for (const wanted of wantedPaths) {
    const hit = resolveCollectionPath(collectionPaths, wanted);
    if (hit) {
      resolved.set(hit.id, hit);
    } else {
      logger.info(
        `[librarian] Ignoring unresolvable collection path "${wanted}" for bookmark ${bookmarkId}`,
      );
    }
  }

  let assigned = 0;
  let suppressedCount = 0;
  if (resolved.size > 0) {
    const listIds = [...resolved.keys()];
    const suppressions = await db
      .select({ listId: listSuppressions.listId })
      .from(listSuppressions)
      .where(
        and(
          eq(listSuppressions.bookmarkId, bookmarkId),
          inArray(listSuppressions.listId, listIds),
        ),
      );
    const suppressedIds = new Set(suppressions.map((s) => s.listId));
    suppressedCount = suppressedIds.size;
    const toInsert = listIds.filter((id) => !suppressedIds.has(id));
    if (toInsert.length > 0) {
      // Add-only with attachedBy:'ai'. onConflictDoNothing means an existing
      // human membership is never touched, and re-classification never
      // deletes anything (unlike AI tags, which are wiped and re-written).
      await db
        .insert(bookmarksInLists)
        .values(
          toInsert.map((listId) => ({
            bookmarkId,
            listId,
            attachedBy: "ai" as const,
          })),
        )
        .onConflictDoNothing();
      assigned = toInsert.length;
    }
  }

  // Record (never act on) new-collection proposals; creation is thresholded
  // in a later phase so the taxonomy evolves conservatively.
  if (parsed.newCollectionProposal) {
    const p = parsed.newCollectionProposal;
    const normalizedName = p.name.toLowerCase().replace(/[ \-_]/g, "");
    const parent = resolveCollectionPath(collectionPaths, p.parentPath);
    await db
      .insert(collectionProposals)
      .values({
        userId,
        name: p.name,
        normalizedName,
        parentListId: parent?.id,
        description: p.description,
        exampleBookmarkIds: [bookmarkId],
      })
      .onConflictDoUpdate({
        target: [
          collectionProposals.userId,
          collectionProposals.normalizedName,
        ],
        set: {
          count: sql`${collectionProposals.count} + 1`,
          exampleBookmarkIds: sql`json_insert(coalesce(${collectionProposals.exampleBookmarkIds}, json_array()), '$[#]', ${bookmarkId})`,
        },
      });
  }

  await db.transaction(async (tx) => {
    if (parsed.summary) {
      await tx
        .update(bookmarks)
        .set({ summary: parsed.summary, modifiedAt: new Date() })
        .where(eq(bookmarks.id, bookmarkId));
    }
    await tx
      .insert(librarianClassifications)
      .values({
        bookmarkId,
        contentType: parsed.contentType,
        whySaved: parsed.whySaved,
        intent: parsed.intent,
        rawResponse: parsed,
        status: "success",
        classifiedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: librarianClassifications.bookmarkId,
        set: {
          contentType: parsed.contentType,
          whySaved: parsed.whySaved,
          intent: parsed.intent,
          rawResponse: parsed,
          status: "success",
          classifiedAt: new Date(),
        },
      });
  });

  return { assigned, suppressed: suppressedCount };
}
