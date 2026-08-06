import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import { getInMemoryDB } from "@karakeep/db/drizzle";
import {
  bookmarkLists,
  bookmarks,
  bookmarksInLists,
  collectionProposals,
  librarianClassifications,
  listSuppressions,
  users,
} from "@karakeep/db/schema";
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";

import { applyClassification } from "./applyClassification";
import { buildCollectionPaths } from "./classifyPrompt";

type MemDB = ReturnType<typeof getInMemoryDB>;

async function seed(db: MemDB) {
  const [user] = await db
    .insert(users)
    .values({ name: "Test", email: "t@example.com" })
    .returning();
  const [bookmark] = await db
    .insert(bookmarks)
    .values({ userId: user.id, type: BookmarkTypes.LINK })
    .returning();
  const [github] = await db
    .insert(bookmarkLists)
    .values({ userId: user.id, name: "GitHub", icon: "🐙", type: "manual" })
    .returning();
  const [docAi] = await db
    .insert(bookmarkLists)
    .values({
      userId: user.id,
      name: "Document AI",
      icon: "📄",
      type: "manual",
      parentId: github.id,
    })
    .returning();
  const [tryLater] = await db
    .insert(bookmarkLists)
    .values({ userId: user.id, name: "Try Later", icon: "🧪", type: "manual" })
    .returning();
  const listRows = await db
    .select({
      id: bookmarkLists.id,
      name: bookmarkLists.name,
      description: bookmarkLists.description,
      parentId: bookmarkLists.parentId,
      type: bookmarkLists.type,
    })
    .from(bookmarkLists)
    .where(eq(bookmarkLists.userId, user.id));
  return {
    user,
    bookmark,
    github,
    docAi,
    tryLater,
    paths: buildCollectionPaths(listRows),
  };
}

const BASE_RESULT = {
  contentType: "github_repo" as const,
  summary: "A PDF conversion tool.",
  whySaved: "Useful for document pipelines.",
  intent: "try_later" as const,
  collections: ["GitHub/Document AI"],
  newCollectionProposal: null,
};

describe("applyClassification", () => {
  let db: MemDB;
  beforeEach(() => {
    db = getInMemoryDB(true);
  });

  it("assigns resolved collections and the intent list with attachedBy ai", async () => {
    const s = await seed(db);
    const res = await applyClassification(
      db,
      s.user.id,
      s.bookmark.id,
      BASE_RESULT,
      s.paths,
    );
    expect(res.assigned).toBe(2); // Document AI + Try Later
    const memberships = await db
      .select()
      .from(bookmarksInLists)
      .where(eq(bookmarksInLists.bookmarkId, s.bookmark.id));
    expect(memberships.map((m) => m.listId).sort()).toEqual(
      [s.docAi.id, s.tryLater.id].sort(),
    );
    expect(memberships.every((m) => m.attachedBy === "ai")).toBe(true);

    const bm = await db.query.bookmarks.findFirst({
      where: eq(bookmarks.id, s.bookmark.id),
    });
    expect(bm?.summary).toBe(BASE_RESULT.summary);

    const cls = await db
      .select()
      .from(librarianClassifications)
      .where(eq(librarianClassifications.bookmarkId, s.bookmark.id));
    expect(cls[0].status).toBe("success");
    expect(cls[0].intent).toBe("try_later");
  });

  it("never re-adds to a suppressed list", async () => {
    const s = await seed(db);
    await db
      .insert(listSuppressions)
      .values({ bookmarkId: s.bookmark.id, listId: s.docAi.id });

    const res = await applyClassification(
      db,
      s.user.id,
      s.bookmark.id,
      BASE_RESULT,
      s.paths,
    );
    expect(res.suppressed).toBe(1);
    const memberships = await db
      .select()
      .from(bookmarksInLists)
      .where(eq(bookmarksInLists.bookmarkId, s.bookmark.id));
    expect(memberships.map((m) => m.listId)).toEqual([s.tryLater.id]);
  });

  it("is add-only: re-running never deletes or flips existing memberships", async () => {
    const s = await seed(db);
    // Human placed it somewhere the AI wouldn't.
    await db.insert(bookmarksInLists).values({
      bookmarkId: s.bookmark.id,
      listId: s.github.id,
      attachedBy: "human",
    });
    await applyClassification(
      db,
      s.user.id,
      s.bookmark.id,
      BASE_RESULT,
      s.paths,
    );
    await applyClassification(
      db,
      s.user.id,
      s.bookmark.id,
      BASE_RESULT,
      s.paths,
    );

    const memberships = await db
      .select()
      .from(bookmarksInLists)
      .where(eq(bookmarksInLists.bookmarkId, s.bookmark.id));
    expect(memberships).toHaveLength(3);
    const human = memberships.find((m) => m.listId === s.github.id);
    expect(human?.attachedBy).toBe("human");
  });

  it("ignores unresolvable collection paths instead of failing", async () => {
    const s = await seed(db);
    const res = await applyClassification(
      db,
      s.user.id,
      s.bookmark.id,
      {
        ...BASE_RESULT,
        collections: ["Nonsense/Made Up", "GitHub/Document AI"],
      },
      s.paths,
    );
    expect(res.assigned).toBe(2); // Document AI + Try Later; nonsense dropped
  });

  it("resolves a bare leaf name when it is unique", async () => {
    const s = await seed(db);
    const res = await applyClassification(
      db,
      s.user.id,
      s.bookmark.id,
      { ...BASE_RESULT, collections: ["Document AI"], intent: "none" },
      s.paths,
    );
    expect(res.assigned).toBe(1);
    const memberships = await db
      .select()
      .from(bookmarksInLists)
      .where(eq(bookmarksInLists.bookmarkId, s.bookmark.id));
    expect(memberships[0].listId).toBe(s.docAi.id);
  });

  it("records and counts deduped collection proposals without creating lists", async () => {
    const s = await seed(db);
    const withProposal = {
      ...BASE_RESULT,
      collections: [],
      intent: "none" as const,
      newCollectionProposal: {
        parentPath: "GitHub",
        name: "Speech AI",
        description: "Speech-to-text repos",
      },
    };
    await applyClassification(
      db,
      s.user.id,
      s.bookmark.id,
      withProposal,
      s.paths,
    );
    const [bookmark2] = await db
      .insert(bookmarks)
      .values({ userId: s.user.id, type: BookmarkTypes.LINK })
      .returning();
    await applyClassification(
      db,
      s.user.id,
      bookmark2.id,
      withProposal,
      s.paths,
    );

    const proposals = await db.select().from(collectionProposals);
    expect(proposals).toHaveLength(1);
    expect(proposals[0].count).toBe(2);
    expect(proposals[0].parentListId).toBe(s.github.id);
    expect(proposals[0].exampleBookmarkIds).toEqual([
      s.bookmark.id,
      bookmark2.id,
    ]);
    // No new list was created.
    const lists = await db.select().from(bookmarkLists);
    expect(lists).toHaveLength(3);
  });
});
