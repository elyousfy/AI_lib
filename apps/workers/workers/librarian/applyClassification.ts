import { and, eq, inArray, sql } from "drizzle-orm";

import type { DB } from "@karakeep/db";
import {
  bookmarks,
  bookmarksInLists,
  collectionProposals,
  librarianClassifications,
  listSuppressions,
} from "@karakeep/db/schema";
import logger from "@karakeep/shared/logger";

import {
  CollectionPath,
  LibrarianClassification,
  resolveCollectionPath,
} from "./classifyPrompt";

const INTENT_LIST_NAMES: Record<string, string> = {
  try_later: "Try Later",
  read_later: "Read Later",
  watch_later: "Watch Later",
  reference: "Reference",
};

/**
 * Persist a classification result. Invariants:
 * - Add-only: never deletes or updates an existing list membership.
 * - Suppression-aware: never re-adds to a list the user removed this
 *   bookmark from (user decisions beat AI decisions).
 * - Proposals are recorded, never acted upon here.
 */
export async function applyClassification(
  db: DB,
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
