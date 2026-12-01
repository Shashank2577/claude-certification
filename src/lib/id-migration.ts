// Rewrites stored user progress after a cert's content is restructured (new domain / task ids).
// Driven by content/_staging/<cert>.idmap.json; see scripts/migrate-content-ids.ts for the CLI.
//
// Rules:
// - Answers take their question's location (current bank, then idmap), never a task-to-task map,
//   because task ids can be reused with new meanings. Lessons and flashcards take their id's target.
//   Re-running is a no-op.
// - A retired id (null) keeps its row. Its domain still moves through the domain map, so history
//   keeps counting toward the domain that replaced it.
// - Fields that hold only a domain id are rewritten only while they hold an old id that is not also
//   a new id. That keeps re-runs idempotent. A chained map (old A → B while B is also an old id
//   mapped elsewhere) cannot be resolved safely, so those values are left alone and reported.
import { and, eq } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { activityLog, flashcardReviews, lessonProgress, mockAttempts, questionAttempts, quizSessions, userSettings } from "../db/schema";
import type { StudyPlan } from "./content-types";
import type { MockDomainResult } from "./quiz-types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = PgDatabase<PgQueryResultHKT, any>;

export interface IdMap {
  domains: Record<string, string | null>;
  questions: Record<string, { domainId: string; taskStatementId: string } | null>;
  lessons: Record<string, string | null>;
  flashcards: Record<string, string | null>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Validate an idmap file's JSON. Missing sections are treated as empty; malformed entries throw. */
export function parseIdMap(json: unknown): IdMap {
  if (!isObj(json)) throw new Error("idmap must be a JSON object");
  const section = (name: keyof IdMap) => {
    const v = json[name];
    if (v === undefined) return {};
    if (!isObj(v)) throw new Error(`idmap.${name} must be an object`);
    return v;
  };
  const plain = (name: "domains" | "lessons" | "flashcards") => {
    const out: Record<string, string | null> = {};
    for (const [k, v] of Object.entries(section(name))) {
      if (v !== null && !nonEmpty(v)) throw new Error(`idmap.${name}["${k}"] must be a non-empty string or null`);
      out[k] = v;
    }
    return out;
  };
  const questions: IdMap["questions"] = {};
  for (const [k, v] of Object.entries(section("questions"))) {
    if (v === null) questions[k] = null;
    else if (isObj(v) && nonEmpty(v.domainId) && nonEmpty(v.taskStatementId)) questions[k] = { domainId: v.domainId, taskStatementId: v.taskStatementId };
    else throw new Error(`idmap.questions["${k}"] must be { domainId, taskStatementId } or null`);
  }
  return { domains: plain("domains"), questions, lessons: plain("lessons"), flashcards: plain("flashcards") };
}

/**
 * Domain-only mapper. Returns the new id, or undefined to leave the value alone
 * (unknown, retired, already new, or ambiguous because of a chained map).
 */
export function domainMapper(map: IdMap): { map: (domainId: string) => string | undefined; chained: string[] } {
  const targets = new Set(Object.values(map.domains).filter((v): v is string => !!v));
  const chained = Object.entries(map.domains)
    .filter(([from, to]) => targets.has(from) && to !== from)
    .map(([from]) => from)
    .sort();
  const ambiguous = new Set(chained);
  return {
    chained,
    map: (id) => {
      const to = map.domains[id];
      if (!to || to === id || ambiguous.has(id)) return undefined;
      return to;
    },
  };
}

/** Prefix marking a task id whose question is gone: kept for the record, never matched to a current task. */
export const RETIRED_TASK_PREFIX = "retired:";

export interface MigrationOptions {
  dryRun: boolean;
  /**
   * Where each question lives in the content now deployed (questionId → ids). It wins over the map,
   * so answers to questions added after the restructure stay put on a re-run.
   */
  currentQuestions: ReadonlyMap<string, { domainId: string; taskStatementId: string }>;
  /** New domain names and weights, to relabel stored mock breakdowns. Optional. */
  domains?: readonly { id: string; name: string; weight: number }[];
}

export interface MigrationReport {
  certId: string;
  dryRun: boolean;
  /** Rows changed (or that would change) per table. */
  updated: Record<string, number>;
  /** Stored rows that reference ids the map retires. They are kept; the app skips them. */
  retiredRefs: { questions: number; lessons: number; flashcards: number };
  warnings: string[];
}

/** Rewrite one mock breakdown, merging entries that land on the same new domain. */
export function remapBreakdown(
  list: readonly MockDomainResult[],
  mapDomain: (id: string) => string | undefined,
  names?: ReadonlyMap<string, { name: string; weight: number }>,
): MockDomainResult[] {
  const out = new Map<string, MockDomainResult>();
  for (const d of list) {
    if (!d || typeof d.domainId !== "string") continue;
    const id = mapDomain(d.domainId) ?? d.domainId;
    const moved = id !== d.domainId;
    const label = moved ? names?.get(id) : undefined;
    const prev = out.get(id);
    if (prev) {
      prev.correct += Number(d.correct) || 0;
      prev.total += Number(d.total) || 0;
    } else {
      out.set(id, { domainId: id, name: label?.name ?? d.name, weight: label?.weight ?? d.weight, correct: Number(d.correct) || 0, total: Number(d.total) || 0 });
    }
  }
  return [...out.values()];
}

/** Rewrite quiz / flashcard block refIds (domain ids) in a saved study plan for this cert. */
export function remapPlan(plan: StudyPlan, mapDomain: (id: string) => string | undefined): StudyPlan {
  return {
    ...plan,
    days: plan.days.map((day) => ({
      ...day,
      blocks: day.blocks.map((b) => {
        if ((b.kind !== "quiz" && b.kind !== "flashcards") || !b.refId) return b;
        const to = mapDomain(b.refId);
        return to ? { ...b, refId: to } : b;
      }),
    })),
  };
}

/** Key-order-insensitive JSON equality (jsonb does not keep key order). */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (isObj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]));
  return v;
}
const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

/**
 * Apply (or, with dryRun, only count) the id rewrite for one cert. Writes run in one transaction.
 * Safe to run repeatedly: a second run reports zero updates.
 */
export async function migrateContentIds(db: AnyDb, certId: string, map: IdMap, opts: MigrationOptions): Promise<MigrationReport> {
  const { map: mapDomain, chained } = domainMapper(map);
  const report: MigrationReport = {
    certId,
    dryRun: opts.dryRun,
    updated: { question_attempts: 0, lesson_progress: 0, flashcard_reviews: 0, mock_attempts: 0, user_settings: 0, quiz_sessions: 0, activity_log: 0 },
    retiredRefs: { questions: 0, lessons: 0, flashcards: 0 },
    warnings: chained.length ? [`Chained domain ids left unchanged where they appear alone (old id is also a new id): ${chained.join(", ")}`] : [],
  };
  const names = new Map((opts.domains ?? []).map((d) => [d.id, { name: d.name, weight: d.weight }]));

  await db.transaction(async (t) => {
    const write = async (fn: () => Promise<unknown>) => {
      if (!opts.dryRun) await fn();
    };

    // question_attempts: task ids can be reused with a new meaning (Developer: old 2.1 ≠ new 2.1), so a
    // task id is never mapped task-to-task. Each row takes its question's location: the current bank
    // first, then the idmap. A question in neither is retired: its domain still follows the domain map
    // (so domain mastery keeps the history) but its task id is marked retired and drops out of task stats.
    const attempts = await t
      .select({ id: questionAttempts.id, questionId: questionAttempts.questionId, domainId: questionAttempts.domainId, taskId: questionAttempts.taskId })
      .from(questionAttempts)
      .where(eq(questionAttempts.certId, certId));
    const unknown = new Set<string>();
    for (const a of attempts) {
      const loc = opts.currentQuestions.get(a.questionId) ?? map.questions[a.questionId] ?? null;
      let next: { domainId: string; taskId: string };
      if (loc) next = { domainId: loc.domainId, taskId: loc.taskStatementId };
      else {
        report.retiredRefs.questions++;
        if (!(a.questionId in map.questions)) unknown.add(a.questionId);
        next = {
          domainId: mapDomain(a.domainId) ?? a.domainId,
          taskId: a.taskId.startsWith(RETIRED_TASK_PREFIX) ? a.taskId : `${RETIRED_TASK_PREFIX}${a.taskId}`,
        };
      }
      if (next.domainId === a.domainId && next.taskId === a.taskId) continue;
      report.updated.question_attempts++;
      await write(() => t.update(questionAttempts).set(next).where(eq(questionAttempts.id, a.id)));
    }
    if (unknown.size) report.warnings.push(`${unknown.size} answered question id(s) are in neither the idmap nor the current bank; treated as retired: ${[...unknown].sort().slice(0, 10).join(", ")}`);

    // lesson_progress: lesson ids are stable; the domain follows the lesson map.
    const lessons = await t
      .select({ userId: lessonProgress.userId, lessonId: lessonProgress.lessonId, domainId: lessonProgress.domainId })
      .from(lessonProgress)
      .where(eq(lessonProgress.certId, certId));
    for (const l of lessons) {
      const target = map.lessons[l.lessonId];
      if (target === null) report.retiredRefs.lessons++;
      const domainId = target ?? mapDomain(l.domainId) ?? l.domainId;
      if (domainId === l.domainId) continue;
      report.updated.lesson_progress++;
      await write(() =>
        t.update(lessonProgress).set({ domainId }).where(and(eq(lessonProgress.userId, l.userId), eq(lessonProgress.lessonId, l.lessonId))),
      );
    }

    // flashcard_reviews: same, keyed by card.
    const cards = await t
      .select({ userId: flashcardReviews.userId, cardId: flashcardReviews.cardId, domainId: flashcardReviews.domainId })
      .from(flashcardReviews)
      .where(eq(flashcardReviews.certId, certId));
    for (const c of cards) {
      const target = map.flashcards[c.cardId];
      if (target === null) report.retiredRefs.flashcards++;
      const domainId = target ?? mapDomain(c.domainId) ?? c.domainId;
      if (domainId === c.domainId) continue;
      report.updated.flashcard_reviews++;
      await write(() =>
        t.update(flashcardReviews).set({ domainId }).where(and(eq(flashcardReviews.userId, c.userId), eq(flashcardReviews.cardId, c.cardId))),
      );
    }

    // mock_attempts: stored per-domain breakdown of submitted mocks.
    const mocks = await t
      .select({ id: mockAttempts.id, breakdown: mockAttempts.domainBreakdown })
      .from(mockAttempts)
      .where(eq(mockAttempts.certId, certId));
    for (const m of mocks) {
      if (!Array.isArray(m.breakdown) || m.breakdown.length === 0) continue;
      const next = remapBreakdown(m.breakdown as MockDomainResult[], mapDomain, names);
      if (sameJson(next, m.breakdown)) continue;
      report.updated.mock_attempts++;
      await write(() => t.update(mockAttempts).set({ domainBreakdown: next }).where(eq(mockAttempts.id, m.id)));
    }

    // user_settings.plan: quiz and flashcard blocks point at domain ids.
    const settings = await t.select({ userId: userSettings.userId, plan: userSettings.plan }).from(userSettings);
    for (const s of settings) {
      const plan = s.plan;
      if (!plan || plan.certId !== certId || !Array.isArray(plan.days)) continue;
      const next = remapPlan(plan, mapDomain);
      if (sameJson(next, plan)) continue;
      report.updated.user_settings++;
      await write(() => t.update(userSettings).set({ plan: next }).where(eq(userSettings.userId, s.userId)));
    }

    // quiz_sessions.filters: { certId, domainId?, taskId? } kept for history and never read back.
    // Only the domain is remapped; a reused task id cannot be told apart from a new one, so taskId is left as is.
    const sessions = await t.select({ id: quizSessions.id, filters: quizSessions.filters }).from(quizSessions);
    for (const s of sessions) {
      const f = s.filters ?? {};
      if (f.certId !== certId || typeof f.domainId !== "string") continue;
      const to = mapDomain(f.domainId);
      if (!to) continue;
      report.updated.quiz_sessions++;
      await write(() => t.update(quizSessions).set({ filters: { ...f, domainId: to } }).where(eq(quizSessions.id, s.id)));
    }

    // activity_log: lesson events carry meta.domainId; refId is the lesson id.
    const lessonIds = new Set(lessons.map((l) => l.lessonId).concat(Object.keys(map.lessons)));
    const events = await t.select({ id: activityLog.id, refId: activityLog.refId, meta: activityLog.meta }).from(activityLog).where(eq(activityLog.kind, "lesson"));
    for (const e of events) {
      const meta = e.meta ?? {};
      if (!e.refId || !lessonIds.has(e.refId) || typeof meta.domainId !== "string") continue;
      const target = map.lessons[e.refId];
      const to = target ?? mapDomain(meta.domainId);
      if (!to || to === meta.domainId) continue;
      report.updated.activity_log++;
      await write(() => t.update(activityLog).set({ meta: { ...meta, domainId: to } }).where(eq(activityLog.id, e.id)));
    }
  });
  return report;
}

export interface MigrationArgs {
  certIds: string[];
  apply: boolean;
  remote: boolean;
}

/** CLI flags for scripts/migrate-content-ids.ts. Writing needs --apply; a non-local database needs --remote. */
export function parseMigrationArgs(argv: readonly string[]): MigrationArgs {
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  for (const f of flags) if (f !== "--apply" && f !== "--remote") throw new Error(`Unknown flag ${f}`);
  const certIds = argv.filter((a) => !a.startsWith("--"));
  if (certIds.length === 0) throw new Error("Usage: migrate-content-ids.ts <certId> [...] [--apply] [--remote]");
  return { certIds, apply: flags.has("--apply"), remote: flags.has("--remote") };
}
