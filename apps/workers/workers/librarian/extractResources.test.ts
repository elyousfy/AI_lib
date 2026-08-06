import { describe, expect, it } from "vitest";

import {
  extractResourceUrls,
  normalizeGithubUrl,
  normalizeUrl,
} from "./extractResources";

describe("normalizeUrl", () => {
  it("strips tracking params but keeps meaningful ones", () => {
    expect(
      normalizeUrl("https://example.com/a?utm_source=x&page=2&fbclid=123"),
    ).toBe("https://example.com/a?page=2");
  });

  it("strips fragments", () => {
    expect(normalizeUrl("https://example.com/a#section")).toBe(
      "https://example.com/a",
    );
  });

  it("strips trailing prose punctuation", () => {
    expect(normalizeUrl("https://example.com/a.")).toBe(
      "https://example.com/a",
    );
    expect(normalizeUrl("https://example.com/a),")).toBe(
      "https://example.com/a",
    );
  });

  it("rejects non-http(s) protocols", () => {
    expect(normalizeUrl("ftp://example.com/a")).toBeNull();
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
  });

  it("rejects garbage", () => {
    expect(normalizeUrl("not a url")).toBeNull();
  });
});

describe("normalizeGithubUrl", () => {
  it("canonicalizes a plain repo URL", () => {
    expect(
      normalizeGithubUrl("https://github.com/VikParuchuri/marker"),
    ).toEqual({
      owner: "vikparuchuri",
      repo: "marker",
      canonicalUrl: "https://github.com/vikparuchuri/marker",
    });
  });

  it("strips /tree/, /blob/ and other deep paths", () => {
    expect(
      normalizeGithubUrl("https://github.com/foo/bar/tree/main/src")
        ?.canonicalUrl,
    ).toBe("https://github.com/foo/bar");
    expect(
      normalizeGithubUrl("https://github.com/foo/bar/blob/main/README.md")
        ?.canonicalUrl,
    ).toBe("https://github.com/foo/bar");
    expect(
      normalizeGithubUrl("https://github.com/foo/bar/issues/12")?.canonicalUrl,
    ).toBe("https://github.com/foo/bar");
  });

  it("strips .git suffix, query and fragment", () => {
    expect(
      normalizeGithubUrl("https://github.com/foo/bar.git")?.canonicalUrl,
    ).toBe("https://github.com/foo/bar");
    expect(
      normalizeGithubUrl(
        "https://github.com/PaddlePaddle/PaddleOCR?tab=readme-ov-file#features",
      )?.canonicalUrl,
    ).toBe("https://github.com/paddlepaddle/paddleocr");
  });

  it("handles www prefix", () => {
    expect(
      normalizeGithubUrl("https://www.github.com/foo/bar")?.canonicalUrl,
    ).toBe("https://github.com/foo/bar");
  });

  it("rejects non-repo github.com URLs", () => {
    for (const url of [
      "https://github.com/features/copilot",
      "https://github.com/orgs/foo/repositories",
      "https://github.com/topics/ocr",
      "https://github.com/trending",
      "https://github.com/marketplace/actions/checkout",
      "https://github.com/settings/profile",
      "https://github.com/foo",
      "https://github.com",
    ]) {
      expect(normalizeGithubUrl(url)).toBeNull();
    }
  });

  it("rejects non-github hosts", () => {
    expect(normalizeGithubUrl("https://gitlab.com/foo/bar")).toBeNull();
    expect(normalizeGithubUrl("https://github.io/foo/bar")).toBeNull();
  });
});

describe("extractResourceUrls", () => {
  const LINKEDIN_STYLE_HTML = `
    <article>
      <p>I tested three document AI tools.</p>
      <p><a href="https://github.com/VikParuchuri/marker">Marker</a> is great at tables.</p>
      <p><a href="https://github.com/docling-project/docling">Docling</a> has the best layout analysis.</p>
      <p>PaddleOCR: <a href="https://github.com/PaddlePaddle/PaddleOCR?tab=readme-ov-file#features">https://github.com/PaddlePaddle/PaddleOCR</a></p>
      <p>Follow me on <a href="https://www.linkedin.com/in/someone/">LinkedIn</a></p>
      <p><a href="https://example.com/login?next=/post">Sign in to comment</a></p>
      <p><a href="https://twitter.com/intent/tweet?url=x">Share on Twitter</a></p>
    </article>`;

  it("extracts and canonicalizes repo URLs, filters social/auth noise", () => {
    const urls = extractResourceUrls({
      sourceUrl: "https://www.linkedin.com/posts/someone_post-activity-123",
      htmlContent: LINKEDIN_STYLE_HTML,
      maxResources: 10,
    });
    expect(urls).toEqual([
      "https://github.com/vikparuchuri/marker",
      "https://github.com/docling-project/docling",
      "https://github.com/paddlepaddle/paddleocr",
    ]);
  });

  it("dedups repeated mentions of the same repo", () => {
    const urls = extractResourceUrls({
      text: "Check https://github.com/foo/bar and also https://github.com/foo/bar/tree/main plus https://github.com/Foo/Bar.git",
      maxResources: 10,
    });
    expect(urls).toEqual(["https://github.com/foo/bar"]);
  });

  it("excludes the source URL itself", () => {
    const urls = extractResourceUrls({
      sourceUrl: "https://github.com/foo/bar",
      htmlContent: `<a href="https://github.com/foo/bar">self</a> <a href="https://github.com/other/repo">other</a>`,
      maxResources: 10,
    });
    expect(urls).toEqual(["https://github.com/other/repo"]);
  });

  it("extracts plain-text URLs from text bookmarks", () => {
    const urls = extractResourceUrls({
      text: "Great tool: https://github.com/foo/bar. Also see https://usefulsite.dev/tools/converter",
      maxResources: 10,
    });
    expect(urls).toEqual([
      "https://github.com/foo/bar",
      "https://usefulsite.dev/tools/converter",
    ]);
  });

  it("respects the max resources cap", () => {
    const text = Array.from(
      { length: 20 },
      (_, i) => `https://github.com/owner/repo${i}`,
    ).join(" ");
    expect(extractResourceUrls({ text, maxResources: 5 })).toHaveLength(5);
  });

  it("returns empty for empty content", () => {
    expect(extractResourceUrls({ maxResources: 10 })).toEqual([]);
  });

  it("keeps non-github content URLs but drops bare social domains", () => {
    const urls = extractResourceUrls({
      text: "Video at https://www.youtube.com/watch?v=abc and docs at https://docs.python.org/3/library/re.html",
      maxResources: 10,
    });
    // YouTube is filtered as a social host (the video IS the source usually);
    // real content docs stay.
    expect(urls).toEqual(["https://docs.python.org/3/library/re.html"]);
  });
});
