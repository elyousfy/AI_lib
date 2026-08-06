import { eq } from "drizzle-orm";
import { workerStatsCounter } from "metrics";
import { fetchWithProxy } from "network";
import { withWorkerEventLog, withWorkerTracing } from "workerTracing";

import type { ZGithubEnrichmentRequest } from "@karakeep/shared-server";
import { db } from "@karakeep/db";
import { bookmarkLinks, bookmarks, githubRepos } from "@karakeep/db/schema";
import {
  addLogFields,
  EmbeddingsQueue,
  GithubEnrichmentQueue,
  LibrarianQueue,
  triggerSearchReindex,
  zGithubEnrichmentRequestSchema,
} from "@karakeep/shared-server";
import serverConfig from "@karakeep/shared/config";
import logger from "@karakeep/shared/logger";
import {
  DequeuedJob,
  getQueueClient,
  QueueRetryAfterError,
} from "@karakeep/shared/queueing";

const README_EXCERPT_MAX_BYTES = 8 * 1024;
const GITHUB_API = "https://api.github.com";

export class GithubEnrichmentWorker {
  static async build() {
    logger.info("Starting github enrichment worker ...");
    const worker = (
      await getQueueClient()
    ).createRunner<ZGithubEnrichmentRequest>(
      GithubEnrichmentQueue,
      {
        run: withWorkerTracing(
          "githubEnrichmentWorker.run",
          withWorkerEventLog("githubEnrichmentWorker.run", runEnrichment),
        ),
        onComplete: async (job) => {
          workerStatsCounter.labels("githubEnrichment", "completed").inc();
          logger.info(`[githubEnrichment][${job.id}] Completed successfully`);
        },
        onError: async (job) => {
          workerStatsCounter.labels("githubEnrichment", "failed").inc();
          logger.error(
            `[githubEnrichment][${job.id}] job failed: ${job.error}\n${job.error.stack}`,
          );
          if (job.numRetriesLeft == 0 && job.data) {
            workerStatsCounter
              .labels("githubEnrichment", "failed_permanent")
              .inc();
            await db
              .update(githubRepos)
              .set({ enrichStatus: "failure" })
              .where(eq(githubRepos.bookmarkId, job.data.bookmarkId))
              .catch(() => ({}));
            // Still classify: the LLM can work from crawled content alone.
            await enqueueClassify(job.data.bookmarkId);
          }
        },
      },
      {
        concurrency: serverConfig.librarian.githubNumWorkers,
        pollIntervalMs: 1000,
        timeoutSecs: serverConfig.librarian.githubJobTimeoutSec,
        validator: zGithubEnrichmentRequestSchema,
      },
    );
    return worker;
  }
}

async function enqueueClassify(bookmarkId: string) {
  await LibrarianQueue.enqueue(
    { type: "classify", bookmarkId },
    { idempotencyKey: `classify:${bookmarkId}` },
  );
}

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "personal-ai-librarian",
  };
  if (serverConfig.librarian.githubToken) {
    headers.Authorization = `Bearer ${serverConfig.librarian.githubToken}`;
  }
  return headers;
}

function retryDelayFromHeaders(response: {
  headers: { get(name: string): string | null };
}): number {
  const reset = response.headers.get("x-ratelimit-reset");
  if (reset) {
    const resetMs = parseInt(reset, 10) * 1000 - Date.now();
    if (Number.isFinite(resetMs) && resetMs > 0) {
      // +jitter so multiple jobs don't stampede the moment the window opens.
      return resetMs + Math.floor(Math.random() * 5000);
    }
  }
  return 60_000;
}

async function runEnrichment(job: DequeuedJob<ZGithubEnrichmentRequest>) {
  const { bookmarkId, owner, repo } = job.data;
  addLogFields<"githubEnrichmentWorker.run">({
    "bookmark.id": bookmarkId,
    "github.owner": owner,
    "github.repo": repo,
  });

  const bookmark = await db.query.bookmarks.findFirst({
    where: eq(bookmarks.id, bookmarkId),
    with: { link: true },
  });
  if (!bookmark) {
    logger.warn(`[githubEnrichment][${job.id}] Bookmark ${bookmarkId} gone`);
    return;
  }

  const repoResponse = await fetchWithProxy(
    `${GITHUB_API}/repos/${owner}/${repo}`,
    {
      headers: githubHeaders(),
      signal: AbortSignal.timeout(
        serverConfig.librarian.githubJobTimeoutSec * 1000,
      ),
    },
  );
  if (
    repoResponse.status === 403 &&
    repoResponse.headers.get("x-ratelimit-remaining") === "0"
  ) {
    throw new QueueRetryAfterError(
      `GitHub rate limit hit for ${owner}/${repo}`,
      retryDelayFromHeaders(repoResponse),
    );
  }
  if (repoResponse.status === 404) {
    // Private/deleted repo: record the failure, but classification proceeds.
    await upsertRepoRow(bookmarkId, owner, repo, null, null);
    await enqueueClassify(bookmarkId);
    return;
  }
  if (!repoResponse.ok) {
    throw new Error(
      `GitHub API returned ${repoResponse.status} for ${owner}/${repo}`,
    );
  }
  const repoData = (await repoResponse.json()) as {
    description: string | null;
    language: string | null;
    topics?: string[];
    stargazers_count: number;
    forks_count: number;
    open_issues_count: number;
    archived: boolean;
    pushed_at: string | null;
    full_name?: string;
  };

  let readmeExcerpt: string | null = null;
  try {
    const readmeResponse = await fetchWithProxy(
      `${GITHUB_API}/repos/${owner}/${repo}/readme`,
      {
        headers: {
          ...githubHeaders(),
          Accept: "application/vnd.github.raw+json",
        },
        signal: AbortSignal.timeout(
          serverConfig.librarian.githubJobTimeoutSec * 1000,
        ),
      },
    );
    if (readmeResponse.ok) {
      const text = await readmeResponse.text();
      readmeExcerpt = text.substring(0, README_EXCERPT_MAX_BYTES);
    }
  } catch (e) {
    logger.warn(
      `[githubEnrichment][${job.id}] README fetch failed for ${owner}/${repo}: ${e}`,
    );
  }

  await upsertRepoRow(bookmarkId, owner, repo, repoData, readmeExcerpt);
  addLogFields<"githubEnrichmentWorker.run">({
    "github.stars": repoData.stargazers_count,
  });

  // GitHub serves SPA shells to plain fetches; backfill title/description
  // from the API when the crawler came up empty.
  if (bookmark.link) {
    const patch: Partial<typeof bookmarkLinks.$inferInsert> = {};
    if (!bookmark.link.title) {
      patch.title = repoData.full_name ?? `${owner}/${repo}`;
    }
    if (!bookmark.link.description && repoData.description) {
      patch.description = repoData.description;
    }
    if (Object.keys(patch).length > 0) {
      await db
        .update(bookmarkLinks)
        .set(patch)
        .where(eq(bookmarkLinks.id, bookmarkId));
    }
  }

  const enqueueOpts = { priority: job.priority, groupId: bookmark.userId };
  await triggerSearchReindex(bookmarkId, enqueueOpts);
  if (serverConfig.embedding.enableAutoIndexing) {
    // Re-embed with the repo metadata in the profile; tagging already ran on
    // the crawl path, so don't re-trigger it.
    await EmbeddingsQueue.enqueue(
      {
        type: "embed",
        bookmarkId,
        force: true,
        runTaggingOnComplete: false,
      },
      enqueueOpts,
    );
  }
  await enqueueClassify(bookmarkId);
}

async function upsertRepoRow(
  bookmarkId: string,
  owner: string,
  repo: string,
  repoData: {
    description: string | null;
    language: string | null;
    topics?: string[];
    stargazers_count: number;
    forks_count: number;
    open_issues_count: number;
    archived: boolean;
    pushed_at: string | null;
  } | null,
  readmeExcerpt: string | null,
) {
  const row = {
    bookmarkId,
    owner,
    repo,
    description: repoData?.description ?? null,
    primaryLanguage: repoData?.language ?? null,
    topics: repoData?.topics ?? null,
    stars: repoData?.stargazers_count ?? null,
    forks: repoData?.forks_count ?? null,
    openIssues: repoData?.open_issues_count ?? null,
    archived: repoData?.archived ?? null,
    pushedAt: repoData?.pushed_at ? new Date(repoData.pushed_at) : null,
    readmeExcerpt,
    fetchedAt: new Date(),
    enrichStatus: (repoData ? "success" : "failure") as "success" | "failure",
  };
  await db
    .insert(githubRepos)
    .values(row)
    .onConflictDoUpdate({ target: githubRepos.bookmarkId, set: row });
}
