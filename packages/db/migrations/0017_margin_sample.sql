CREATE TABLE IF NOT EXISTS "margin_sample" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"credit_line_id" uuid NOT NULL,
	"ltv_bps" integer NOT NULL,
	"state" text NOT NULL,
	"sampled_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "margin_sample" ADD CONSTRAINT "margin_sample_credit_line_id_credit_line_id_fk" FOREIGN KEY ("credit_line_id") REFERENCES "public"."credit_line"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "margin_sample_line_sampled_idx" ON "margin_sample" USING btree ("credit_line_id","sampled_at");