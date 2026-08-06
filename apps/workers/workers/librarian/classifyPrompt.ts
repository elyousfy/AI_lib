import { z } from "zod";

export const zLibrarianClassificationSchema = z.object({
  contentType: z.enum([
    "github_repo",
    "article",
    "video",
    "recipe",
    "product",
    "post",
    "paper",
    "tool",
    "other",
  ]),
  summary: z.string(),
  whySaved: z.string(),
  intent: z.enum([
    "try_later",
    "read_later",
    "watch_later",
    "reference",
    "none",
  ]),
  collections: z.array(z.string()),
  newCollectionProposal: z
    .object({
      parentPath: z.string(),
      name: z.string(),
      description: z.string(),
    })
    .nullable(),
});
export type LibrarianClassification = z.infer<
  typeof zLibrarianClassificationSchema
>;

export interface ListRow {
  id: string;
  name: string;
  description: string | null;
  parentId: string | null;
  type: "manual" | "smart";
}

export interface CollectionPath {
  id: string;
  path: string;
  description: string | null;
}

/**
 * Flatten the user's manual list tree into "Parent/Child" paths the LLM can
 * pick from (and we can resolve back to list ids).
 */
export function buildCollectionPaths(rows: ListRow[]): CollectionPath[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const paths: CollectionPath[] = [];
  for (const row of rows) {
    if (row.type !== "manual") {
      continue;
    }
    const segments: string[] = [];
    let cursor: ListRow | undefined = row;
    let guard = 0;
    while (cursor && guard < 20) {
      segments.unshift(cursor.name);
      cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
      guard++;
    }
    paths.push({
      id: row.id,
      path: segments.join("/"),
      description: row.description,
    });
  }
  paths.sort((a, b) => a.path.localeCompare(b.path));
  return paths;
}

export function resolveCollectionPath(
  paths: CollectionPath[],
  wanted: string,
): CollectionPath | undefined {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .split("/")
      .map((seg) => seg.trim())
      .filter(Boolean)
      .join("/");
  const wantedNorm = norm(wanted);
  return (
    paths.find((p) => norm(p.path) === wantedNorm) ??
    // Fall back to a unique leaf-name match ("Document AI" for
    // "GitHub/Document AI") so slightly-off LLM paths still resolve.
    singleOrUndefined(
      paths.filter(
        (p) => norm(p.path).split("/").pop() === wantedNorm.split("/").pop(),
      ),
    )
  );
}

function singleOrUndefined<T>(arr: T[]): T | undefined {
  return arr.length === 1 ? arr[0] : undefined;
}

export interface ClassifyPromptInput {
  title: string | null;
  url: string | null;
  sourceDomain: string | null;
  description: string | null;
  contentExcerpt: string | null;
  github: {
    owner: string;
    repo: string;
    description: string | null;
    primaryLanguage: string | null;
    topics: string[] | null;
    stars: number | null;
    archived: boolean | null;
    readmeExcerpt: string | null;
  } | null;
  collections: CollectionPath[];
}

export function buildClassifyPrompt(input: ClassifyPromptInput): string {
  const lines: string[] = [];
  lines.push(
    `You are a personal librarian. Classify the saved item below and file it into the user's existing collections.`,
    ``,
    `Rules:`,
    `- "collections" MUST only contain paths copied EXACTLY from the collection list below. Choose 1-3. Use [] if nothing fits.`,
    `- Prefer the most specific fitting collection (e.g. "GitHub/Document AI" over "GitHub").`,
    `- "intent": what the user most plausibly wants to do with this item later; "none" if unclear.`,
    `- "summary": 1-2 plain sentences on what the item IS.`,
    `- "whySaved": one sentence on why this was likely worth saving.`,
    `- "newCollectionProposal": only when the item clearly belongs to a theme with NO fitting existing collection; parentPath must be an existing top-level path. Otherwise null.`,
    `- If the content looks like an error page, login wall, or CAPTCHA, use contentType "other", collections [], intent "none".`,
    ``,
    `Existing collections:`,
  );
  for (const c of input.collections) {
    lines.push(`- ${c.path}${c.description ? ` — ${c.description}` : ""}`);
  }
  lines.push(``, `Saved item:`);
  if (input.title) lines.push(`Title: ${input.title}`);
  if (input.url) lines.push(`URL: ${input.url}`);
  if (input.sourceDomain) lines.push(`Source domain: ${input.sourceDomain}`);
  if (input.description) lines.push(`Description: ${input.description}`);
  if (input.github) {
    const g = input.github;
    lines.push(
      ``,
      `This item is a GitHub repository:`,
      `Repo: ${g.owner}/${g.repo}`,
    );
    if (g.description) lines.push(`Repo description: ${g.description}`);
    if (g.primaryLanguage) lines.push(`Language: ${g.primaryLanguage}`);
    if (g.topics && g.topics.length > 0)
      lines.push(`Topics: ${g.topics.join(", ")}`);
    if (g.stars !== null) lines.push(`Stars: ${g.stars}`);
    if (g.archived) lines.push(`Archived: yes`);
    if (g.readmeExcerpt) lines.push(`README excerpt:\n${g.readmeExcerpt}`);
  }
  if (input.contentExcerpt) {
    lines.push(``, `Content excerpt:`, input.contentExcerpt);
  }
  return lines.join("\n");
}
