CREATE TABLE IF NOT EXISTS "settled_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"table_id" text NOT NULL,
	"name" text NOT NULL,
	"small_blind" integer NOT NULL,
	"big_blind" integer NOT NULL,
	"hands_played" integer NOT NULL,
	"started_ts" bigint,
	"ended_ts" bigint NOT NULL,
	"settlement" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "settled_sessions_ended_idx" ON "settled_sessions" USING btree ("ended_ts");