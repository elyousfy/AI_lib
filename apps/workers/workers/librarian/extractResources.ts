/**
 * Deterministic resource extraction. No AI here by design: URL discovery,
 * GitHub detection and normalization are plain code so they are cheap,
 * testable, and never hallucinate.
 */

export interface GithubRepoRef {
  owner: string;
  repo: string;
  canonicalUrl: string;
}

// Path prefixes on github.com that are never repositories.
const GITHUB_NON_REPO_PREFIXES = new Set([
  "features",
  "topics",
  "collections",
  "trending",
  "sponsors",
  "orgs",
  "organizations",
  "marketplace",
  "settings",
  "notifications",
  "issues",
  "pulls",
  "explore",
  "search",
  "login",
  "join",
  "signup",
  "about",
  "pricing",
  "contact",
  "site",
  "security",
  "customer-stories",
  "enterprise",
  "team",
  "readme",
  "events",
  "apps",
  "new",
  "codespaces",
  "dashboard",
  "watching",
  "stars",
]);

// Hosts whose links are share/tracking chrome rather than content.
const NOISE_HOST_PATTERNS = [
  /(^|\.)googletagmanager\.com$/,
  /(^|\.)google-analytics\.com$/,
  /(^|\.)doubleclick\.net$/,
  /(^|\.)facebook\.com$/,
  /(^|\.)fb\.com$/,
  /(^|\.)twitter\.com$/,
  /(^|\.)x\.com$/,
  /(^|\.)linkedin\.com$/,
  /(^|\.)instagram\.com$/,
  /(^|\.)tiktok\.com$/,
  /(^|\.)youtube\.com$/,
  /(^|\.)youtu\.be$/,
  /(^|\.)reddit\.com$/,
  /(^|\.)pinterest\.com$/,
  /(^|\.)whatsapp\.com$/,
  /(^|\.)t\.me$/,
  /(^|\.)apple\.com$/,
  /(^|\.)play\.google\.com$/,
  /(^|\.)policies\.google\.com$/,
  /(^|\.)accounts\.google\.com$/,
  /(^|\.)gstatic\.com$/,
  /(^|\.)googleapis\.com$/,
  /(^|\.)cloudflare\.com$/,
  /(^|\.)w3\.org$/,
  /(^|\.)schema\.org$/,
];

// Path fragments that indicate auth/legal/share plumbing, not content.
const NOISE_PATH_PATTERNS = [
  /\/(login|signin|sign-in|signup|sign-up|register|logout|auth|oauth)([/?#]|$)/i,
  /\/(privacy|terms|legal|cookies|cookie-policy|imprint)([/?#]|$)/i,
  /\/(share|sharer|intent\/tweet|shareArticle)([/?#]|$)/i,
  /\/cdn-cgi\//i,
];

const TRACKING_PARAMS = [
  /^utm_/i,
  /^fbclid$/i,
  /^gclid$/i,
  /^mc_cid$/i,
  /^mc_eid$/i,
  /^igshid$/i,
  /^ref$/i,
  /^ref_src$/i,
  /^trk$/i,
  /^si$/i,
];

const URL_REGEX = /https?:\/\/[^\s<>"'()[\]{}\\]+/gi;
// href/src attributes catch relative-protocol and quoted URLs the bare regex
// misses (quotes terminate the match above).
const HREF_REGEX = /href=["']?(https?:\/\/[^"'\s>]+)["']?/gi;

/** Strip tracking params, fragments, and trailing punctuation; keep meaning. */
export function normalizeUrl(raw: string): string | null {
  let candidate = raw.trim();
  // Strip trailing punctuation that regex extraction drags along from prose.
  candidate = candidate.replace(/[.,;:!?'"”’)\]}>]+$/, "");
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  url.hash = "";
  const toDelete: string[] = [];
  url.searchParams.forEach((_v, k) => {
    if (TRACKING_PARAMS.some((p) => p.test(k))) {
      toDelete.push(k);
    }
  });
  toDelete.forEach((k) => url.searchParams.delete(k));
  let s = url.toString();
  if (s.endsWith("/") && url.pathname === "/" && !url.search) {
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * Recognize a GitHub repository URL and canonicalize it to
 * https://github.com/{owner}/{repo} (lowercased, .git and /tree|/blob tails
 * stripped). Returns null for non-repo github.com URLs.
 */
export function normalizeGithubUrl(raw: string): GithubRepoRef | null {
  const normalized = normalizeUrl(raw);
  if (!normalized) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "github.com") {
    return null;
  }
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments.length < 2) {
    return null;
  }
  const owner = segments[0].toLowerCase();
  let repo = segments[1].toLowerCase();
  if (GITHUB_NON_REPO_PREFIXES.has(owner)) {
    return null;
  }
  repo = repo.replace(/\.git$/, "");
  if (!/^[a-z0-9-_.]+$/.test(owner) || !/^[a-z0-9-_.]+$/.test(repo)) {
    return null;
  }
  return {
    owner,
    repo,
    canonicalUrl: `https://github.com/${owner}/${repo}`,
  };
}

function isNoiseUrl(normalized: string): boolean {
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return true;
  }
  const host = url.hostname.toLowerCase();
  if (NOISE_HOST_PATTERNS.some((p) => p.test(host))) {
    return true;
  }
  if (NOISE_PATH_PATTERNS.some((p) => p.test(url.pathname + url.search))) {
    return true;
  }
  // Bare domains rarely identify a specific resource worth extracting;
  // GitHub repo URLs never hit this branch (they have a path).
  return false;
}

export interface ExtractInput {
  /** The URL of the source bookmark itself (excluded from results). */
  sourceUrl?: string | null;
  htmlContent?: string | null;
  description?: string | null;
  text?: string | null;
  maxResources: number;
}

/**
 * Extract candidate resource URLs from a bookmark's stored content.
 * Deterministic, deduplicated, source-URL-excluded, noise-filtered, capped.
 * GitHub repo URLs are canonicalized so re-mentions dedup to one resource.
 */
export function extractResourceUrls(input: ExtractInput): string[] {
  const found: string[] = [];
  const push = (raw: string) => {
    found.push(raw);
  };

  for (const blob of [input.htmlContent, input.description, input.text]) {
    if (!blob) {
      continue;
    }
    for (const m of blob.matchAll(HREF_REGEX)) {
      push(m[1]);
    }
    for (const m of blob.matchAll(URL_REGEX)) {
      push(m[0]);
    }
  }

  const sourceNormalized = input.sourceUrl
    ? normalizeUrl(input.sourceUrl)
    : null;
  const sourceGithub = input.sourceUrl
    ? normalizeGithubUrl(input.sourceUrl)
    : null;

  const seen = new Set<string>();
  const results: string[] = [];
  for (const raw of found) {
    const github = normalizeGithubUrl(raw);
    const normalized = github ? github.canonicalUrl : normalizeUrl(raw);
    if (!normalized) {
      continue;
    }
    if (seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    if (sourceNormalized && normalized === sourceNormalized) {
      continue;
    }
    if (sourceGithub && normalized === sourceGithub.canonicalUrl) {
      continue;
    }
    if (!github && isNoiseUrl(normalized)) {
      continue;
    }
    results.push(normalized);
    if (results.length >= input.maxResources) {
      break;
    }
  }
  return results;
}
