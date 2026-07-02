ALTER TABLE "game_tables" ADD COLUMN "started_ts" bigint;--> statement-breakpoint
ALTER TABLE "game_tables" ADD COLUMN "biggest_pot" bigint;--> statement-breakpoint
ALTER TABLE "game_tables" ADD COLUMN "auto_deal" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "game_tables" ADD COLUMN "paused" boolean DEFAULT false NOT NULL;