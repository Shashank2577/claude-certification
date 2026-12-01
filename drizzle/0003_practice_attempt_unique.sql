-- Drop duplicate practice answers left by the old double-submit race (keep the first), so the unique index can be built.
DELETE FROM "question_attempts" a USING "question_attempts" b
WHERE a."session_id" IS NOT NULL AND a."mode" = 'practice'
  AND b."session_id" = a."session_id" AND b."mode" = 'practice'
  AND b."user_id" = a."user_id" AND b."question_id" = a."question_id"
  AND b."id" < a."id";
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_attempts_practice_session_question" ON "question_attempts" USING btree ("user_id","session_id","question_id") WHERE "question_attempts"."session_id" IS NOT NULL AND "question_attempts"."mode" = 'practice';
