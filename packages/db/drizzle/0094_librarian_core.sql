CREATE TABLE `bookmarkRelations` (
	`sourceId` text NOT NULL,
	`targetId` text NOT NULL,
	`relationType` text NOT NULL,
	`createdBy` text DEFAULT 'ai' NOT NULL,
	`createdAt` integer NOT NULL,
	PRIMARY KEY(`sourceId`, `targetId`, `relationType`),
	FOREIGN KEY (`sourceId`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`targetId`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `bookmarkRelations_targetId_idx` ON `bookmarkRelations` (`targetId`);--> statement-breakpoint
CREATE TABLE `collectionProposals` (
	`id` text PRIMARY KEY NOT NULL,
	`userId` text NOT NULL,
	`name` text NOT NULL,
	`normalizedName` text NOT NULL,
	`parentListId` text,
	`description` text,
	`exampleBookmarkIds` text,
	`count` integer DEFAULT 1 NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`createdAt` integer NOT NULL,
	FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parentListId`) REFERENCES `bookmarkLists`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `collectionProposals_user_name_idx` ON `collectionProposals` (`userId`,`normalizedName`);--> statement-breakpoint
CREATE TABLE `githubRepos` (
	`bookmarkId` text PRIMARY KEY NOT NULL,
	`owner` text NOT NULL,
	`repo` text NOT NULL,
	`description` text,
	`primaryLanguage` text,
	`topics` text,
	`stars` integer,
	`forks` integer,
	`openIssues` integer,
	`archived` integer,
	`pushedAt` integer,
	`readmeExcerpt` text,
	`fetchedAt` integer,
	`enrichStatus` text DEFAULT 'pending' NOT NULL,
	FOREIGN KEY (`bookmarkId`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `githubRepos_owner_repo_idx` ON `githubRepos` (`owner`,`repo`);--> statement-breakpoint
CREATE TABLE `librarianClassifications` (
	`bookmarkId` text PRIMARY KEY NOT NULL,
	`contentType` text,
	`whySaved` text,
	`intent` text,
	`rawResponse` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`classifiedAt` integer,
	FOREIGN KEY (`bookmarkId`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `listSuppressions` (
	`bookmarkId` text NOT NULL,
	`listId` text NOT NULL,
	`createdAt` integer NOT NULL,
	PRIMARY KEY(`bookmarkId`, `listId`),
	FOREIGN KEY (`bookmarkId`) REFERENCES `bookmarks`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`listId`) REFERENCES `bookmarkLists`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `bookmarksInLists` ADD `attachedBy` text DEFAULT 'human' NOT NULL;