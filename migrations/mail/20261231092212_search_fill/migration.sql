-- How far the search index is filled. A later migration that empties the index also sets this
-- row back to 'Filling', without a position. This one empties nothing: the first fill writes
-- every entry again in place, so a search finds all mail meanwhile.
CREATE TABLE `search_fill` (
	`search_fill_id` text PRIMARY KEY,
	`state` text NOT NULL,
	`position` text,
	`indexed` integer NOT NULL,
	CONSTRAINT "search_fill_only_row" CHECK("search_fill_id" = 'only'),
	CONSTRAINT "search_fill_state" CHECK("state" in ('Filling', 'Filled'))
);
--> statement-breakpoint
INSERT INTO `search_fill` VALUES ('only', 'Filling', NULL, 0);
