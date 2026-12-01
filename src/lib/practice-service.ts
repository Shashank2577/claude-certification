import "server-only";
import { sql } from "drizzle-orm";
import { getQuestion } from "./content";
import { num } from "./db";
import { XP } from "./gamification";
import { isCorrect } from "./scoring";
import type { AnswerFeedback } from "./quiz-types";
import { recordActivity } from "./repo/activity";
import { bumpQuizSession, getQuizSession, recordAttempt } from "./repo/attempts";

export interface AnswerInput {
  questionId: string;
  selected: string[];
  ms: number;
  mode: "practice" | "lesson-check";
  sessionId?: string | null;
}

/** Scores one practice or lesson-check answer for an authenticated user. */
export async function submitAnswer(userId: number, input: AnswerInput): Promise<AnswerFeedback | { error: string }> {
  const q = getQuestion(input.questionId);
  if (!q) return { error: "Question not found." };
  const valid = new Set(q.options.map((o) => o.id));
  const selected = [...new Set((input.selected ?? []).filter((s) => valid.has(s)))];
  if (selected.length === 0) return { error: "Pick an answer first." };

  let sessionId: string | null = null;
  if (input.sessionId) {
    const s = await getQuizSession(userId, input.sessionId);
    if (!s || s.finishedAt) return { error: "This practice session has ended." };
    const ids = s.questionIds;
    if (!ids.includes(q.id)) return { error: "That question isn't part of this session." };
    // One scored answer per question per session.
    const already = (await num(sql`SELECT COUNT(*)::int n FROM question_attempts WHERE user_id = ${userId} AND session_id = ${s.id} AND question_id = ${q.id}`)) > 0;
    if (already) return { error: "You already answered this one." };
    sessionId = s.id;
  }

  const correct = isCorrect(selected, q.correct);
  const ms = Math.max(0, Math.min(Number(input.ms) || 0, 30 * 60_000));
  const inserted = await recordAttempt({
    userId: userId,
    questionId: q.id,
    certId: q.certId,
    domainId: q.domainId,
    taskId: q.taskStatementId,
    selected,
    correct,
    ms,
    mode: input.mode === "lesson-check" ? "lesson-check" : "practice",
    sessionId,
  });
  // A concurrent duplicate submit lost the race at the unique index: no counter bump, no XP.
  if (!inserted) return { error: "You already answered this one." };
  if (sessionId) await bumpQuizSession(sessionId, correct);
  const reward = await recordActivity(userId, {
    kind: "answer",
    refId: q.id,
    xp: correct ? XP.answerCorrect : XP.answerWrong,
    minutes: ms / 60_000,
    meta: { correct: correct ? 1 : 0, mode: input.mode },
  });
  return { correct, correctIds: q.correct, explanation: q.explanation, whyWrong: q.whyWrong, mindset: q.mindset, visualId: q.visualId, reward };
}

