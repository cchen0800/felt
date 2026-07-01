CREATE TABLE IF NOT EXISTS "completed_hands" (
	"table_id" text NOT NULL,
	"hand_no" integer NOT NULL,
	"button_seat" integer NOT NULL,
	"board" jsonb NOT NULL,
	"events" jsonb NOT NULL,
	"payouts" jsonb NOT NULL,
	"final_stacks" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "completed_hands_table_id_hand_no_pk" PRIMARY KEY("table_id","hand_no")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "game_tables" (
	"id" text PRIMARY KEY NOT NULL,
	"config" jsonb NOT NULL,
	"host_user_id" text,
	"button_seat" integer,
	"hand_no" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ledger_entries" (
	"table_id" text NOT NULL,
	"seq" integer NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"chips" bigint NOT NULL,
	CONSTRAINT "ledger_entries_table_id_seq_pk" PRIMARY KEY("table_id","seq")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "table_seats" (
	"table_id" text NOT NULL,
	"seat_no" integer NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"stack" bigint NOT NULL,
	CONSTRAINT "table_seats_table_id_seat_no_pk" PRIMARY KEY("table_id","seat_no")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "completed_hands" ADD CONSTRAINT "completed_hands_table_id_game_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."game_tables"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_table_id_game_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."game_tables"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "table_seats" ADD CONSTRAINT "table_seats_table_id_game_tables_id_fk" FOREIGN KEY ("table_id") REFERENCES "public"."game_tables"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
