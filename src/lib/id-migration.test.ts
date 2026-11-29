// Content-id migration against an in-memory PGlite with the real schema.
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { activityLog, flashcardReviews, lessonProgress, mockAttempts, questionAttempts, quizSessions, userSettings } from "@/db/schema";
import { createUser } from "./repo/users";
import { recordAttempt } from "./repo/attempts";
import { markLessonDone } from "./repo/progress";
import { updateSettings } from "./repo/settings";
import { createMockAttempt, markMockSubmitted, mockSeenQuestions } from "./repo/mock";
import { domainMapper, migrateContentIds, parseIdMap, parseMigrationArgs, remapBreakdown, remapPlan, RETIRED_TASK_PREFIX, type IdMap } from "./id-migration";
import type { StudyPlan } from "./content-types";

beforeAll(async () => {
  await getDb();
});

const CERT = "mig-cert";

const MAP: IdMap = parseIdMap({
  domains: { "d1-old": "d1-new", "d2-old": "d2-new", "d3-gone": null, "d4-same": "d4-same" },
  questions: {
    q1: { domainId: "d1-new", taskStatementId: "1.1" },
    q2: { domainId: "d2-new", taskStatementId: "2.3" },
    q3: null,
  },
  lessons: { l1: "d2-new", l2: null },
  flashcards: { c1: "d1-new", c2: null },
});

const NO_BANK = new Map<string, { domainId: string; taskStatementId: string }>();

async function seed(email: string) {
  const u = await createUser({ email, name: "M", passwordHash: "x", role: "user" });
  const att = (questionId: string, domainId: string, taskId: string, certId = CERT) =>
    recordAttempt({ userId: u.id, questionId, certId, domainId, taskId, selected: ["A"], correct: true, ms: 1000, mode: "practice" });
  await att("q1", "d1-old", "old-1");
  await att("q2", "d1-old", "old-2"); // moves domain via its explicit target
  await att("q3", "d2-old", "old-3"); // retired, domain still follows the map
  await att("q4", "d3-gone", "old-4"); // not in the map, retired domain: untouched
  await att("q1", "d1-old", "old-1", "other-cert"); // other cert: untouched
  await markLessonDone(u.id, { id: "l1", certId: CERT, domainId: "d1-old" });
  await markLessonDone(u.id, { id: "l2", certId: CERT, domainId: "d1-old" });
  const db = await getDb();
  await db.insert(flashcardReviews).values([
    { userId: u.id, cardId: "c1", certId: CERT, domainId: "d2-old", ease: 2.5, interval: 1, reps: 1, lapses: 0, dueDay: "2026-12-01", lastGrade: 3, reviewedAt: 1 },
    { userId: u.id, cardId: "c2", certId: CERT, domainId: "d1-old", ease: 2.5, interval: 1, reps: 1, lapses: 0, dueDay: "2026-12-01", lastGrade: 3, reviewedAt: 1 },
  ]);
  const mock = await createMockAttempt(u.id, CERT, ["q1", "q2", "q3"], 60_000);
  await markMockSubmitted(u.id, mock.id, {
    state: { ...mock.state, answers: { q1: ["A"] } },
    score: 400,
    correct: 1,
    total: 3,
    passed: false,
    breakdown: [
      { domainId: "d1-old", name: "Old one", weight: 50, correct: 1, total: 2 },
      { domainId: "d2-old", name: "Old two", weight: 30, correct: 0, total: 1 },
      { domainId: "d3-gone", name: "Gone", weight: 20, correct: 0, total: 0 },
    ],
  });
  const plan: StudyPlan = {
    id: "p",
    title: "P",
    certId: CERT,
    description: "",
    days: [
      {
        day: 1,
        title: "D1",
        blocks: [
          { kind: "lesson", refId: "l1", title: "L", minutes: 5 },
          { kind: "quiz", refId: "d1-old", title: "Q", minutes: 5 },
          { kind: "flashcards", refId: "d3-gone", title: "F", minutes: 5 },
          { kind: "mock", refId: null, title: "M", minutes: 120 },
        ],
      },
    ],
  };
  await updateSettings(u.id, { plan });
  await db.insert(quizSessions).values({ id: `qs-${u.id}`, userId: u.id, mode: "domain", filters: { certId: CERT, domainId: "d2-old" }, questionIds: ["q2"], createdAt: 1 });
  await db.insert(activityLog).values({ userId: u.id, kind: "lesson", refId: "l1", xp: 10, minutes: 5, meta: { title: "L", domainId: "d1-old" }, day: "2026-11-01", createdAt: 1 });
  return { userId: u.id, mockId: mock.id };
}

describe("parseIdMap", () => {
  it("accepts the staging format and fills missing sections", () => {
    expect(parseIdMap({ domains: { a: "b" } })).toEqual({ domains: { a: "b" }, questions: {}, lessons: {}, flashcards: {} });
  });
  it("rejects malformed entries with a useful message", () => {
    expect(() => parseIdMap(null)).toThrow(/object/);
    expect(() => parseIdMap([])).toThrow(/object/);
    expect(() => parseIdMap({ domains: [] })).toThrow(/idmap.domains/);
    expect(() => parseIdMap({ domains: { a: 3 } })).toThrow(/domains\["a"\]/);
    expect(() => parseIdMap({ lessons: { a: "" } })).toThrow(/lessons\["a"\]/);
    expect(() => parseIdMap({ questions: { q: { domainId: "d" } } })).toThrow(/questions\["q"\]/);
    expect(() => parseIdMap({ questions: { q: "d1" } })).toThrow(/questions/);
  });
});

describe("parseMigrationArgs", () => {
  it("defaults to a local dry run", () => {
    expect(parseMigrationArgs(["developer"])).toEqual({ certIds: ["developer"], apply: false, remote: false });
  });
  it("needs explicit flags to write or go remote, and rejects unknown flags", () => {
    expect(parseMigrationArgs(["a", "b", "--apply", "--remote"])).toEqual({ certIds: ["a", "b"], apply: true, remote: true });
    expect(() => parseMigrationArgs(["a", "--force"])).toThrow(/Unknown flag/);
    expect(() => parseMigrationArgs(["--apply"])).toThrow(/Usage/);
  });
});

describe("domainMapper", () => {
  it("maps old ids, leaves new, retired, identity and unknown ids alone", () => {
    const { map, chained } = domainMapper(MAP);
    expect(chained).toEqual([]);
    expect(map("d1-old")).toBe("d1-new");
    expect(map("d1-new")).toBeUndefined();
    expect(map("d3-gone")).toBeUndefined();
    expect(map("d4-same")).toBeUndefined();
    expect(map("nope")).toBeUndefined();
  });
  it("refuses to guess on chained maps (old A → B while B is also old)", () => {
    const { map, chained } = domainMapper(parseIdMap({ domains: { a: "b", b: "c", c: "c" } }));
    expect(chained).toEqual(["b"]);
    expect(map("a")).toBe("b");
    expect(map("b")).toBeUndefined();
  });
});

describe("remapBreakdown / remapPlan", () => {
  it("merges breakdown entries that land on one domain and relabels them", () => {
    const merged = parseIdMap({ domains: { x: "n", y: "n" } });
    const out = remapBreakdown(
      [
        { domainId: "x", name: "X", weight: 10, correct: 1, total: 2 },
        { domainId: "y", name: "Y", weight: 20, correct: 2, total: 3 },
        { domainId: "z", name: "Z", weight: 5, correct: 0, total: 1 },
      ],
      domainMapper(merged).map,
      new Map([["n", { name: "New", weight: 30 }]]),
    );
    expect(out).toEqual([
      { domainId: "n", name: "New", weight: 30, correct: 3, total: 5 },
      { domainId: "z", name: "Z", weight: 5, correct: 0, total: 1 },
    ]);
  });
  it("tolerates junk breakdown entries", () => {
    expect(remapBreakdown([null, { domainId: 3 }] as never, () => undefined)).toEqual([]);
  });
  it("rewrites only quiz and flashcard block domain refs", () => {
    const plan: StudyPlan = {
      id: "p",
      title: "",
      certId: CERT,
      description: "",
      days: [{ day: 1, title: "", blocks: [{ kind: "lesson", refId: "d1-old", title: "", minutes: 1 }, { kind: "quiz", refId: "d1-old", title: "", minutes: 1 }, { kind: "quiz", refId: null, title: "", minutes: 1 }] }],
    };
    const out = remapPlan(plan, domainMapper(MAP).map);
    expect(out.days[0].blocks.map((b) => b.refId)).toEqual(["d1-old", "d1-new", null]);
  });
});

describe("migrateContentIds", () => {
  it("dry run reports changes without writing", async () => {
    const { userId } = await seed("dry@example.com");
    const db = await getDb();
    const before = await db.select().from(questionAttempts).where(eq(questionAttempts.userId, userId));
    const r = await migrateContentIds(db, CERT, MAP, { dryRun: true, currentQuestions: NO_BANK });
    expect(r.dryRun).toBe(true);
    expect(r.updated.question_attempts).toBeGreaterThanOrEqual(3);
    const after = await db.select().from(questionAttempts).where(eq(questionAttempts.userId, userId));
    expect(after).toEqual(before);
  });

  it("rewrites every table, keeps retired rows, and is idempotent", async () => {
    const { userId, mockId } = await seed("apply@example.com");
    const db = await getDb();
    const r = await migrateContentIds(db, CERT, MAP, { dryRun: false, currentQuestions: NO_BANK, domains: [{ id: "d1-new", name: "New one", weight: 50 }, { id: "d2-new", name: "New two", weight: 30 }] });
    expect(r.retiredRefs.questions).toBeGreaterThanOrEqual(1);
    expect(r.retiredRefs.lessons).toBeGreaterThanOrEqual(1);
    expect(r.retiredRefs.flashcards).toBeGreaterThanOrEqual(1);

    const attempts = await db.select().from(questionAttempts).where(eq(questionAttempts.userId, userId));
    const byQ = (q: string, cert = CERT) => attempts.find((a) => a.questionId === q && a.certId === cert)!;
    expect(byQ("q1")).toMatchObject({ domainId: "d1-new", taskId: "1.1" });
    expect(byQ("q2")).toMatchObject({ domainId: "d2-new", taskId: "2.3" });
    expect(byQ("q3")).toMatchObject({ domainId: "d2-new", taskId: `${RETIRED_TASK_PREFIX}old-3` });
    expect(byQ("q4")).toMatchObject({ domainId: "d3-gone", taskId: `${RETIRED_TASK_PREFIX}old-4` });
    expect(r.warnings.some((w) => w.includes("q4"))).toBe(true);
    expect(byQ("q1", "other-cert")).toMatchObject({ domainId: "d1-old", taskId: "old-1" });
    expect(attempts).toHaveLength(5);

    const lessons = await db.select().from(lessonProgress).where(eq(lessonProgress.userId, userId));
    expect(Object.fromEntries(lessons.map((l) => [l.lessonId, l.domainId]))).toEqual({ l1: "d2-new", l2: "d1-new" });

    const cards = await db.select().from(flashcardReviews).where(eq(flashcardReviews.userId, userId));
    expect(Object.fromEntries(cards.map((c) => [c.cardId, c.domainId]))).toEqual({ c1: "d1-new", c2: "d1-new" });

    const [mock] = await db.select().from(mockAttempts).where(eq(mockAttempts.id, mockId));
    expect(mock.domainBreakdown).toEqual([
      { domainId: "d1-new", name: "New one", weight: 50, correct: 1, total: 2 },
      { domainId: "d2-new", name: "New two", weight: 30, correct: 0, total: 1 },
      { domainId: "d3-gone", name: "Gone", weight: 20, correct: 0, total: 0 },
    ]);

    const [s] = await db.select().from(userSettings).where(eq(userSettings.userId, userId));
    expect(s.plan!.days[0].blocks.map((b) => b.refId)).toEqual(["l1", "d1-new", "d3-gone", null]);

    const [qs] = await db.select().from(quizSessions).where(eq(quizSessions.userId, userId));
    expect(qs.filters).toEqual({ certId: CERT, domainId: "d2-new" });

    const [ev] = await db.select().from(activityLog).where(eq(activityLog.userId, userId));
    expect(ev.meta).toEqual({ title: "L", domainId: "d2-new" });

    // Second run: nothing left to change.
    const again = await migrateContentIds(db, CERT, MAP, { dryRun: false, currentQuestions: NO_BANK });
    expect(Object.values(again.updated).every((n) => n === 0)).toBe(true);
    const attempts2 = await db.select().from(questionAttempts).where(eq(questionAttempts.userId, userId));
    expect(attempts2).toEqual(attempts);
  });

  it("never maps task-to-task when task ids are reused with new meanings (Developer)", async () => {
    const DEV = "dev-reuse";
    const u = await createUser({ email: "reuse@example.com", name: "R", passwordHash: "x", role: "user" });
    const att = (questionId: string, taskId: string) =>
      recordAttempt({ userId: u.id, questionId, certId: DEV, domainId: "d2-apps", taskId, selected: ["A"], correct: true, ms: 0, mode: "practice" });
    await att("qa", "2.1"); // old 2.1 question that now belongs to 3.2 in another domain
    await att("qb", "2.4"); // old 2.4 question that is now 2.1 ("Messages API Mechanics")
    await att("qc", "2.1"); // retired question that was 2.1: must not count toward new 2.1
    await att("qn", "2.1"); // question added in the new bank and answered after the deploy
    const map = parseIdMap({
      domains: { "d2-apps": "d2-apps", "d3-code": "d3-code" },
      questions: { qa: { domainId: "d3-code", taskStatementId: "3.2" }, qb: { domainId: "d2-apps", taskStatementId: "2.1" }, qc: null, stale: { domainId: "d2-apps", taskStatementId: "2.2" } },
    });
    const bank = new Map([
      ["qa", { domainId: "d3-code", taskStatementId: "3.2" }],
      ["qb", { domainId: "d2-apps", taskStatementId: "2.1" }],
      ["qn", { domainId: "d2-apps", taskStatementId: "2.1" }],
    ]);
    const db = await getDb();
    await migrateContentIds(db, DEV, map, { dryRun: false, currentQuestions: bank });
    const rows = await db.select().from(questionAttempts).where(eq(questionAttempts.certId, DEV));
    const by = Object.fromEntries(rows.map((r) => [r.questionId, `${r.domainId}/${r.taskId}`]));
    expect(by).toEqual({ qa: "d3-code/3.2", qb: "d2-apps/2.1", qc: `d2-apps/${RETIRED_TASK_PREFIX}2.1`, qn: "d2-apps/2.1" });
    const again = await migrateContentIds(db, DEV, map, { dryRun: false, currentQuestions: bank });
    expect(again.updated.question_attempts).toBe(0);
  });

  it("prefers the deployed bank over a stale idmap entry", async () => {
    const C = "bank-wins";
    const u = await createUser({ email: "bankwins@example.com", name: "B", passwordHash: "x", role: "user" });
    await recordAttempt({ userId: u.id, questionId: "q", certId: C, domainId: "d1", taskId: "1.1", selected: ["A"], correct: true, ms: 0, mode: "practice" });
    const db = await getDb();
    await migrateContentIds(db, C, parseIdMap({ questions: { q: { domainId: "d1", taskStatementId: "1.9" } } }), {
      dryRun: false,
      currentQuestions: new Map([["q", { domainId: "d2", taskStatementId: "2.2" }]]),
    });
    const [row] = await db.select().from(questionAttempts).where(eq(questionAttempts.certId, C));
    expect(row).toMatchObject({ domainId: "d2", taskId: "2.2" });
  });

  it("does nothing for a cert with no rows or an empty map", async () => {
    const db = await getDb();
    const r = await migrateContentIds(db, "no-such-cert", MAP, { dryRun: false, currentQuestions: NO_BANK });
    expect(Object.values(r.updated).every((n) => n === 0)).toBe(true);
    const empty = await migrateContentIds(db, "bank-wins", parseIdMap({}), { dryRun: false, currentQuestions: new Map([["q", { domainId: "d2", taskStatementId: "2.2" }]]) });
    expect(Object.values(empty.updated).every((n) => n === 0)).toBe(true);
  });
});

describe("mockSeenQuestions", () => {
  it("collects every question shown in earlier mocks, answered or not, with the latest time", async () => {
    const u = await createUser({ email: "seen@example.com", name: "S", passwordHash: "x", role: "user" });
    const a = await createMockAttempt(u.id, "seen-cert", ["s1", "s2"], 60_000);
    const b = await createMockAttempt(u.id, "seen-cert", ["s2", "s3"], 60_000);
    await createMockAttempt(u.id, "other", ["o1"], 60_000);
    await recordAttempt({ userId: u.id, questionId: "s9", certId: "seen-cert", domainId: "d", taskId: "t", selected: ["A"], correct: true, ms: 0, mode: "mock" });
    await recordAttempt({ userId: u.id, questionId: "p1", certId: "seen-cert", domainId: "d", taskId: "t", selected: ["A"], correct: true, ms: 0, mode: "practice" });
    const seen = await mockSeenQuestions(u.id, "seen-cert");
    expect([...seen.keys()].sort()).toEqual(["s1", "s2", "s3", "s9"]);
    expect(seen.get("s2")).toBe(Math.max(a.startedAt, b.startedAt));
    expect(seen.has("o1")).toBe(false);
    expect(seen.has("p1")).toBe(false);
  });

  it("is empty for a new user", async () => {
    const u = await createUser({ email: "fresh@example.com", name: "F", passwordHash: "x", role: "user" });
    expect((await mockSeenQuestions(u.id, "seen-cert")).size).toBe(0);
  });
});
