CREATE TABLE "certificate_files" (
	"certificate_id" uuid PRIMARY KEY NOT NULL,
	"pdf" "bytea" NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "certificates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" text NOT NULL,
	"candidate_id" uuid NOT NULL,
	"enrolment_no" text NOT NULL,
	"candidate_name" text NOT NULL,
	"phone" text NOT NULL,
	"course_code" text NOT NULL,
	"course_name" text NOT NULL,
	"centre_id" text NOT NULL,
	"centre_name" text NOT NULL,
	"district_id" text NOT NULL,
	"batch_id" uuid NOT NULL,
	"batch_revision" integer NOT NULL,
	"rule_version_id" uuid NOT NULL,
	"rule_version" integer NOT NULL,
	"qualified" boolean NOT NULL,
	"override_reason" text,
	"override_by" text,
	"status" text NOT NULL,
	"verification_code_hash" text NOT NULL,
	"issued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"revoke_reason" text,
	"replaced_by_id" uuid,
	"replaces_id" uuid,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "certificates_number_unique" UNIQUE("number")
);
--> statement-breakpoint
CREATE TABLE "corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"certificate_id" uuid NOT NULL,
	"current_name" text NOT NULL,
	"requested_name" text NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"decided_by" text,
	"decided_by_name" text,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"new_certificate_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dead_letters" (
	"id" serial PRIMARY KEY NOT NULL,
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"error" text NOT NULL,
	"deliveries" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issuance_batches" (
	"batch_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer NOT NULL,
	"total" integer NOT NULL,
	"status" text DEFAULT 'IN_PROGRESS' NOT NULL,
	"approved_event_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "issuance_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"leased_until" timestamp with time zone,
	"leased_by" text,
	"last_error" text,
	"skip_reason" text,
	"certificate_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"type" text NOT NULL,
	"aggregate_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE TABLE "processed_events" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_events_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "certificates_one_valid_per_course" ON "certificates" USING btree ("enrolment_no","course_code") WHERE status = 'VALID';--> statement-breakpoint
CREATE UNIQUE INDEX "certificates_one_per_batch_candidate" ON "certificates" USING btree ("batch_id","candidate_id") WHERE replaces_id is null;--> statement-breakpoint
CREATE INDEX "certificates_batch" ON "certificates" USING btree ("batch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "corrections_one_pending" ON "corrections" USING btree ("certificate_id") WHERE status = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "issuance_jobs_batch_candidate" ON "issuance_jobs" USING btree ("batch_id","candidate_id");--> statement-breakpoint
CREATE INDEX "issuance_jobs_status" ON "issuance_jobs" USING btree ("status","leased_until");