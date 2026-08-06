/**
 * Idempotent seed for the AI-librarian starter taxonomy.
 * Creates the collection tree for the single user; re-running is a no-op.
 * Descriptions are written for the LLM collection chooser — keep them short
 * and discriminative.
 *
 * Usage: pnpm --filter @karakeep/db seed:librarian
 */
import { and, eq, isNull } from "drizzle-orm";

import { db } from "./drizzle";
import { bookmarkLists, users } from "./schema";

interface SeedNode {
  name: string;
  icon: string;
  description: string;
  children?: SeedNode[];
}

const TREE: SeedNode[] = [
  {
    name: "GitHub",
    icon: "🐙",
    description: "GitHub repositories, organized by what the project is for.",
    children: [
      {
        name: "AI Agents",
        icon: "🤖",
        description:
          "Repos for building or running autonomous LLM agents, agent frameworks, tool-use orchestration.",
      },
      {
        name: "Document AI",
        icon: "📄",
        description:
          "Repos for document understanding: OCR, PDF parsing, layout analysis, structured extraction from documents.",
      },
      {
        name: "RAG",
        icon: "📚",
        description:
          "Repos for retrieval-augmented generation: vector databases, chunking, retrieval pipelines, embeddings tooling.",
      },
      {
        name: "Browser Automation",
        icon: "🌐",
        description:
          "Repos that drive or automate web browsers: scraping frameworks, testing drivers, agentic browsing.",
      },
      {
        name: "DevTools",
        icon: "🛠️",
        description:
          "Developer tooling repos: CLIs, editors, build tools, debugging, productivity utilities for engineers.",
      },
    ],
  },
  {
    name: "Learning",
    icon: "🎓",
    description: "Educational content: courses, tutorials, explainers, guides.",
    children: [
      {
        name: "AWS",
        icon: "☁️",
        description:
          "Learning material about AWS services and cloud architecture on AWS.",
      },
      {
        name: "LLM Inference",
        icon: "⚡",
        description:
          "Material about serving and optimizing LLMs: quantization, batching, GPU serving, inference engines.",
      },
      {
        name: "System Design",
        icon: "🏗️",
        description:
          "Material about designing large-scale software systems and architecture interviews.",
      },
      {
        name: "Embedded Systems",
        icon: "🔌",
        description:
          "Material about microcontrollers, firmware, RTOS, and hardware-adjacent programming.",
      },
    ],
  },
  {
    name: "Food",
    icon: "🍽️",
    description: "Anything about eating.",
    children: [
      {
        name: "Recipes",
        icon: "🥘",
        description:
          "Recipes to cook: dishes, ingredients, cooking techniques.",
      },
      {
        name: "Restaurants",
        icon: "🍴",
        description: "Restaurants, cafes, and places to eat out.",
      },
    ],
  },
  {
    name: "Websites",
    icon: "🔗",
    description: "Useful websites and web apps that are not GitHub repos.",
    children: [
      {
        name: "Developer Tools",
        icon: "💻",
        description:
          "Web-based tools for developers: converters, playgrounds, API tools, references.",
      },
      {
        name: "Productivity",
        icon: "✅",
        description:
          "Websites/apps for personal productivity, notes, planning, organization.",
      },
      {
        name: "Useful Tools",
        icon: "🧰",
        description:
          "General-purpose handy websites that don't fit developer or productivity buckets.",
      },
    ],
  },
  {
    name: "Research",
    icon: "🔬",
    description: "Papers and research-grade material.",
    children: [
      {
        name: "AI Papers",
        icon: "🧠",
        description: "Machine learning / AI research papers and preprints.",
      },
      {
        name: "Robotics",
        icon: "🦾",
        description: "Robotics research, hardware platforms, embodied AI.",
      },
    ],
  },
  {
    name: "Products",
    icon: "🛒",
    description: "Physical or commercial products being considered or tracked.",
    children: [
      {
        name: "Cars",
        icon: "🚗",
        description: "Cars and automotive products.",
      },
      {
        name: "Electronics",
        icon: "📱",
        description: "Consumer electronics, gadgets, hardware.",
      },
      {
        name: "Software",
        icon: "💿",
        description: "Commercial software products and services.",
      },
    ],
  },
  // Intent lists (flat, cross-cutting — an item can be in a topic AND an intent list)
  {
    name: "Try Later",
    icon: "🧪",
    description:
      "Things to try hands-on: tools, repos, apps the user intends to experiment with.",
  },
  {
    name: "Read Later",
    icon: "📖",
    description: "Articles, posts, papers the user intends to read.",
  },
  {
    name: "Watch Later",
    icon: "🎬",
    description: "Videos and talks the user intends to watch.",
  },
  {
    name: "Reference",
    icon: "📌",
    description:
      "Keep-forever reference material: docs, cheat sheets, canonical guides.",
  },
];

async function ensureList(
  userId: string,
  node: SeedNode,
  parentId: string | null,
): Promise<string> {
  const existing = await db
    .select({ id: bookmarkLists.id })
    .from(bookmarkLists)
    .where(
      and(
        eq(bookmarkLists.userId, userId),
        eq(bookmarkLists.name, node.name),
        parentId === null
          ? isNull(bookmarkLists.parentId)
          : eq(bookmarkLists.parentId, parentId),
      ),
    );
  if (existing.length > 0) {
    return existing[0].id;
  }
  const [created] = await db
    .insert(bookmarkLists)
    .values({
      name: node.name,
      description: node.description,
      icon: node.icon,
      userId,
      type: "manual",
      parentId,
    })
    .returning({ id: bookmarkLists.id });
  console.log(
    `created: ${node.name}${parentId ? ` (child of ${parentId})` : ""}`,
  );
  return created.id;
}

async function seedTree(
  userId: string,
  nodes: SeedNode[],
  parentId: string | null,
) {
  for (const node of nodes) {
    const id = await ensureList(userId, node, parentId);
    if (node.children) {
      await seedTree(userId, node.children, id);
    }
  }
}

async function main() {
  const allUsers = await db
    .select({ id: users.id, email: users.email })
    .from(users);
  if (allUsers.length === 0) {
    console.error("No user exists yet — sign up first, then re-run the seed.");
    process.exit(1);
  }
  if (allUsers.length > 1) {
    console.warn(
      `${allUsers.length} users found; seeding the first (${allUsers[0].email}).`,
    );
  }
  await seedTree(allUsers[0].id, TREE, null);
  console.log("Seed complete.");
}

await main();
