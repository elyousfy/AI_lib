import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, test } from "vitest";

import {
  bookmarkRelations_,
  bookmarksInLists,
  listSuppressions,
} from "@karakeep/db/schema";
import { BookmarkTypes } from "@karakeep/shared/types/bookmarks";

import type { APICallerType, CustomTestContext } from "../testUtils";
import { defaultBeforeEach } from "../testUtils";

beforeEach<CustomTestContext>(defaultBeforeEach(true));

async function createLinkBookmark(api: APICallerType, url: string) {
  const created = await api.bookmarks.createBookmark({
    type: BookmarkTypes.LINK,
    url,
  });
  return created;
}

async function createList(api: APICallerType, name: string) {
  return await api.lists.create({
    name,
    icon: "📚",
    type: "manual",
  });
}

describe("librarian: list membership provenance", () => {
  test<CustomTestContext>("manual addToList records attachedBy human", async ({
    apiCallers,
    db,
  }) => {
    const api = apiCallers[0];
    const bookmark = await createLinkBookmark(api, "https://example.com/a");
    const list = await createList(api, "Provenance List");

    await api.lists.addToList({ listId: list.id, bookmarkId: bookmark.id });

    const rows = await db
      .select()
      .from(bookmarksInLists)
      .where(eq(bookmarksInLists.bookmarkId, bookmark.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].attachedBy).toBe("human");
  });

  test<CustomTestContext>("AI membership does not displace an existing human one", async ({
    apiCallers,
    db,
  }) => {
    const api = apiCallers[0];
    const bookmark = await createLinkBookmark(api, "https://example.com/b");
    const list = await createList(api, "Human First");

    await api.lists.addToList({ listId: list.id, bookmarkId: bookmark.id });
    // Simulate the classify worker's add-only write.
    await db
      .insert(bookmarksInLists)
      .values({ bookmarkId: bookmark.id, listId: list.id, attachedBy: "ai" })
      .onConflictDoNothing();

    const rows = await db
      .select()
      .from(bookmarksInLists)
      .where(eq(bookmarksInLists.bookmarkId, bookmark.id));
    expect(rows).toHaveLength(1);
    expect(rows[0].attachedBy).toBe("human");
  });
});

describe("librarian: suppression on manual removal", () => {
  test<CustomTestContext>("removing a bookmark from a list writes a suppression", async ({
    apiCallers,
    db,
  }) => {
    const api = apiCallers[0];
    const bookmark = await createLinkBookmark(api, "https://example.com/c");
    const list = await createList(api, "Suppress Me");

    await api.lists.addToList({ listId: list.id, bookmarkId: bookmark.id });
    await api.lists.removeFromList({
      listId: list.id,
      bookmarkId: bookmark.id,
    });

    const suppressions = await db
      .select()
      .from(listSuppressions)
      .where(eq(listSuppressions.bookmarkId, bookmark.id));
    expect(suppressions).toHaveLength(1);
    expect(suppressions[0].listId).toBe(list.id);

    // Re-adding by the user is still allowed (suppression only binds the AI).
    await api.lists.addToList({ listId: list.id, bookmarkId: bookmark.id });
    const rows = await db
      .select()
      .from(bookmarksInLists)
      .where(eq(bookmarksInLists.bookmarkId, bookmark.id));
    expect(rows).toHaveLength(1);
  });

  test<CustomTestContext>("suppression insert is idempotent across repeated remove cycles", async ({
    apiCallers,
    db,
  }) => {
    const api = apiCallers[0];
    const bookmark = await createLinkBookmark(api, "https://example.com/d");
    const list = await createList(api, "Cycle List");

    for (let i = 0; i < 2; i++) {
      await api.lists.addToList({ listId: list.id, bookmarkId: bookmark.id });
      await api.lists.removeFromList({
        listId: list.id,
        bookmarkId: bookmark.id,
      });
    }
    const suppressions = await db
      .select()
      .from(listSuppressions)
      .where(eq(listSuppressions.bookmarkId, bookmark.id));
    expect(suppressions).toHaveLength(1);
  });
});

describe("librarian: relations and getRelated", () => {
  test<CustomTestContext>("getRelated returns both edge directions", async ({
    apiCallers,
    db,
  }) => {
    const api = apiCallers[0];
    const post = await createLinkBookmark(api, "https://example.com/post");
    const repo = await createLinkBookmark(api, "https://github.com/foo/bar");

    await db.insert(bookmarkRelations_).values({
      sourceId: post.id,
      targetId: repo.id,
      relationType: "mentions",
      createdBy: "ai",
    });

    const fromPost = await api.bookmarks.getRelated({ bookmarkId: post.id });
    expect(fromPost.mentions).toHaveLength(1);
    expect(fromPost.mentions[0].bookmarkId).toBe(repo.id);
    expect(fromPost.mentions[0].url).toBe("https://github.com/foo/bar");
    expect(fromPost.mentionedIn).toHaveLength(0);

    const fromRepo = await api.bookmarks.getRelated({ bookmarkId: repo.id });
    expect(fromRepo.mentions).toHaveLength(0);
    expect(fromRepo.mentionedIn).toHaveLength(1);
    expect(fromRepo.mentionedIn[0].bookmarkId).toBe(post.id);
  });

  test<CustomTestContext>("re-mention of a deduped bookmark yields one bookmark, two edges", async ({
    apiCallers,
    db,
  }) => {
    const api = apiCallers[0];
    const post1 = await createLinkBookmark(api, "https://example.com/post1");
    const post2 = await createLinkBookmark(api, "https://example.com/post2");

    // Same canonical URL saved twice -> dedup returns the same bookmark.
    const repoFirst = await createLinkBookmark(
      api,
      "https://github.com/foo/bar",
    );
    const repoSecond = await createLinkBookmark(
      api,
      "https://github.com/foo/bar",
    );
    expect(repoSecond.alreadyExists).toBe(true);
    expect(repoSecond.id).toBe(repoFirst.id);

    for (const sourceId of [post1.id, post2.id]) {
      await db
        .insert(bookmarkRelations_)
        .values({
          sourceId,
          targetId: repoFirst.id,
          relationType: "mentions",
          createdBy: "ai",
        })
        .onConflictDoNothing();
    }
    // Duplicate edge insert is a no-op.
    await db
      .insert(bookmarkRelations_)
      .values({
        sourceId: post1.id,
        targetId: repoFirst.id,
        relationType: "mentions",
        createdBy: "ai",
      })
      .onConflictDoNothing();

    const related = await api.bookmarks.getRelated({
      bookmarkId: repoFirst.id,
    });
    expect(related.mentionedIn).toHaveLength(2);
  });

  test<CustomTestContext>("deleting the source keeps the resource but drops the edge", async ({
    apiCallers,
    db,
  }) => {
    const api = apiCallers[0];
    const post = await createLinkBookmark(api, "https://example.com/post3");
    const repo = await createLinkBookmark(api, "https://github.com/x/y");
    await db.insert(bookmarkRelations_).values({
      sourceId: post.id,
      targetId: repo.id,
      relationType: "mentions",
      createdBy: "ai",
    });

    await api.bookmarks.deleteBookmark({ bookmarkId: post.id });

    const edges = await db.select().from(bookmarkRelations_);
    expect(edges).toHaveLength(0);
    // Resource still exists.
    const stillThere = await api.bookmarks.getBookmark({
      bookmarkId: repo.id,
    });
    expect(stillThere.id).toBe(repo.id);
  });

  test<CustomTestContext>("getRelated denies access to another user's bookmark", async ({
    apiCallers,
  }) => {
    const api = apiCallers[0];
    const otherApi = apiCallers[1];
    const post = await createLinkBookmark(api, "https://example.com/post4");
    await expect(
      otherApi.bookmarks.getRelated({ bookmarkId: post.id }),
    ).rejects.toThrow();
  });
});
