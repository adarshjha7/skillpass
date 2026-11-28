CREATE TABLE "events" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"type" text NOT NULL,
	"source" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"trace_id" text NOT NULL,
	"causation_id" uuid,
	"aggregate_type" text NOT NULL,
	"aggregate_id" text NOT NULL,
	"aggregate_version" text NOT NULL,
	"batch_id" uuid,
	"case_id" uuid,
	"certificate_id" uuid,
	"certificate_number" text,
	"message_id" uuid,
	"correction_id" uuid,
	"centre_id" text,
	"district_id" text,
	"actor_id" text,
	"actor_name" text,
	"actor_role" text,
	"on_behalf_of" text,
	"payload" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "events_batch" ON "events" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "events_certificate" ON "events" USING btree ("certificate_id");--> statement-breakpoint
CREATE INDEX "events_number" ON "events" USING btree ("certificate_number");--> statement-breakpoint
CREATE INDEX "events_trace" ON "events" USING btree ("trace_id");--> statement-breakpoint
CREATE INDEX "events_message" ON "events" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "events_seq" ON "events" USING btree ("seq");