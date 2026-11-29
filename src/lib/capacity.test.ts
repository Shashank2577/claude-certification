// Capacity fixes from the prod load test: NAT-friendly rate limits, sign-up quota ordering,
// the practice double-submit race, batched mock inserts and the memoized question map.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { getDb, rows } from "./db";
import { activityLog, questionAttempts } from "@/db/schema";
import { hitRateLimit, LOGIN_EMAIL_RULE, LOGIN_IP_RULE, LOGIN_RULE, SIGNUP_EXISTS_RULE, SIGNUP_RULE } from "./repo/rate-limit";
import { registerUser } from "./signup";
import { createUser } from "./repo/users";
import { createQuizSession, getQuizSession, recordAttempt, recordAttempts, type AttemptInput } from "./repo/attempts";
import { submitAnswer } from "./practice-service";
import { getCertQuestions, getQuestionMap, QUESTION_MAP_RECHECK_MS } from "./content";
import { restoreTicks } from "./checklist-ticks";

beforeAll(async () => {
  await getDb();
});

let ipSeq = 0;
const freshIp = () => `10.9.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;
let emailSeq = 0;
const freshEmail = () => `cap${++emailSeq}@example.com`;

describe("rate limit sizing (P1)", () => {
  it("lets a 20-person office behind one NAT sign up and log in", () => {
    expect(SIGNUP_RULE).toMatchObject({ limit: 50, windowMs: 60 * 60 * 1000 });
    expect(LOGIN_IP_RULE).toMatchObject({ limit: 300, windowMs: 15 * 60 * 1000 });
  });

  it("keeps the per-account brute-force rules unchanged", () => {
    expect(LOGIN_RULE).toMatchObject({ limit: 8, windowMs: 15 * 60 * 1000 });
    expect(LOGIN_EMAIL_RULE).toMatchObject({ limit: 20, windowMs: 60 * 60 * 1000 });
  });

  it("admits 300 logins from one IP in a window and blocks the 301st", async () => {
    const ip = freshIp();
    const t = 5_000_000;
    for (let i = 0; i < LOGIN_IP_RULE.limit; i++) expect(await hitRateLimit(LOGIN_IP_RULE, ip, t)).toBe(0);
    expect(await hitRateLimit(LOGIN_IP_RULE, ip, t)).toBeGreaterThan(0);
  });
});

describe("registerUser (P2: quota spent only on real sign-ups)", () => {
  const good = () => ({ email: freshEmail(), name: "Pat", password: "correct horse 42" });

  it("20 people behind one IP can all sign up", async () => {
    const ip = freshIp();
    for (let i = 0; i < 20; i++) {
      const r = await registerUser(good(), ip);
      expect("user" in r).toBe(true);
    }
  });

  it("does not spend the sign-up quota on invalid input or an existing email", async () => {
    const ip = freshIp();
    const existing = good();
    expect("user" in (await registerUser(existing, ip))).toBe(true);
    // Far more failures than the sign-up quota allows...
    for (let i = 0; i < SIGNUP_RULE.limit + 5; i++) {
      expect(await registerUser({ ...good(), email: "not-an-email" }, ip)).toMatchObject({ error: expect.any(String) });
      expect(await registerUser({ ...good(), password: "x" }, ip)).toMatchObject({ error: expect.any(String) });
    }
    for (let i = 0; i < SIGNUP_EXISTS_RULE.limit; i++) {
      expect(await registerUser(existing, ip)).toMatchObject({ error: expect.stringMatching(/already exists/) });
    }
    // ...and a real sign-up still goes through.
    expect("user" in (await registerUser(good(), ip))).toBe(true);
  });

  it("caps existing-email probes at 30 per hour per IP, then answers generically", async () => {
    expect(SIGNUP_EXISTS_RULE).toMatchObject({ scope: "signup-exists", limit: 30, windowMs: 60 * 60 * 1000 });
    const ip = freshIp();
    const existing = good();
    expect("user" in (await registerUser(existing, ip))).toBe(true);
    for (let i = 0; i < SIGNUP_EXISTS_RULE.limit; i++) {
      expect(await registerUser(existing, ip)).toMatchObject({ error: expect.stringMatching(/already exists/) });
    }
    const tripped = await registerUser(existing, ip);
    expect(tripped).toMatchObject({ error: expect.stringMatching(/Too many sign-ups/) });
    expect("error" in tripped && /already exists/.test(tripped.error)).toBe(false);
    // Another IP is unaffected.
    expect(await registerUser(existing, freshIp())).toMatchObject({ error: expect.stringMatching(/already exists/) });
  });

  it("gives the same generic error for an existing and a new email once both quotas trip", async () => {
    const ip = freshIp();
    const existing = good();
    await registerUser(existing, freshIp());
    for (let i = 0; i < SIGNUP_EXISTS_RULE.limit; i++) await hitRateLimit(SIGNUP_EXISTS_RULE, ip);
    for (let i = 0; i < SIGNUP_RULE.limit; i++) await hitRateLimit(SIGNUP_RULE, ip);
    const a = await registerUser(existing, ip);
    const b = await registerUser(good(), ip);
    expect("error" in a && "error" in b && a.error.replace(/\d+/g, "n") === b.error.replace(/\d+/g, "n")).toBe(true);
    // The probe quota doesn't block genuine new sign-ups by itself.
    const ip2 = freshIp();
    for (let i = 0; i < SIGNUP_EXISTS_RULE.limit + 1; i++) await registerUser(existing, ip2);
    expect("user" in (await registerUser(good(), ip2))).toBe(true);
  });

  it("blocks valid sign-ups past the per-IP limit", async () => {
    const ip = freshIp();
    for (let i = 0; i < SIGNUP_RULE.limit; i++) await hitRateLimit(SIGNUP_RULE, ip);
    const r = await registerUser(good(), ip);
    expect(r).toMatchObject({ error: expect.stringMatching(/Too many sign-ups/) });
  });

  it("normalizes the email and trims the name, and returns the fields on error", async () => {
    const r = await registerUser({ email: "  MiXeD@Example.com ", name: "  Sam ", password: "x" }, freshIp());
    expect(r).toMatchObject({ fields: { email: "mixed@example.com", name: "Sam" } });
  });
});

describe("practice double submit (P3)", () => {
  const input = (u: number, qid: string): AttemptInput => ({ userId: u, questionId: qid, certId: "c", domainId: "d", taskId: "t", selected: ["A"], correct: true, ms: 0, mode: "practice", sessionId: `s-${u}` });

  it("has the partial unique index in the migrated schema", async () => {
    const idx = await rows<{ indexdef: string }>(sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_attempts_practice_session_question'`);
    expect(idx).toHaveLength(1);
    expect(idx[0].indexdef).toMatch(/UNIQUE/);
    expect(idx[0].indexdef).toMatch(/session_id IS NOT NULL/);
    expect(idx[0].indexdef).toMatch(/'practice'/);
  });

  it("recordAttempt inserts once per user, session and question", async () => {
    const u = (await createUser({ email: freshEmail(), name: "U", passwordHash: "x", role: "user" })).id;
    expect(await recordAttempt(input(u, "q1"))).toBe(true);
    expect(await recordAttempt(input(u, "q1"))).toBe(false);
    expect(await recordAttempt(input(u, "q2"))).toBe(true);
    expect(await recordAttempt({ ...input(u, "q1"), sessionId: "other" })).toBe(true);
  });

  it("allows repeats outside practice sessions (no session, lesson checks, mocks)", async () => {
    const u = (await createUser({ email: freshEmail(), name: "U", passwordHash: "x", role: "user" })).id;
    for (let i = 0; i < 2; i++) {
      expect(await recordAttempt({ ...input(u, "q"), sessionId: null })).toBe(true);
      expect(await recordAttempt({ ...input(u, "q"), mode: "lesson-check" })).toBe(true);
      expect(await recordAttempt({ ...input(u, "q"), mode: "mock" })).toBe(true);
    }
  });

  it("concurrent submits of one answer record one attempt, one XP award and one session bump", async () => {
    const u = (await createUser({ email: freshEmail(), name: "U", passwordHash: "x", role: "user" })).id;
    const [q] = getCertQuestions("foundations");
    const sessionId = await createQuizSession(u, "adaptive", {}, [q.id]);
    const answer = { questionId: q.id, selected: q.correct, ms: 1000, mode: "practice" as const, sessionId };
    const results = await Promise.all(Array.from({ length: 5 }, () => submitAnswer(u, answer)));
    expect(results.filter((r) => !("error" in r))).toHaveLength(1);
    expect(results.filter((r) => "error" in r).every((r) => "error" in r && /already answered/.test(r.error))).toBe(true);
    const db = await getDb();
    expect(await db.select().from(questionAttempts).where(and(eq(questionAttempts.userId, u), eq(questionAttempts.sessionId, sessionId)))).toHaveLength(1);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.userId, u), eq(activityLog.kind, "answer")))).toHaveLength(1);
    expect((await getQuizSession(u, sessionId))?.answered).toBe(1);
  });

  it("a sequential resubmit is rejected without XP", async () => {
    const u = (await createUser({ email: freshEmail(), name: "U", passwordHash: "x", role: "user" })).id;
    const [q] = getCertQuestions("foundations");
    const sessionId = await createQuizSession(u, "adaptive", {}, [q.id]);
    const answer = { questionId: q.id, selected: q.correct, ms: 0, mode: "practice" as const, sessionId };
    expect("error" in (await submitAnswer(u, answer))).toBe(false);
    expect(await submitAnswer(u, answer)).toEqual({ error: "You already answered this one." });
  });
});

describe("recordAttempts (batched mock inserts)", () => {
  it("inserts all rows in one call and handles an empty list", async () => {
    const u = (await createUser({ email: freshEmail(), name: "U", passwordHash: "x", role: "user" })).id;
    expect(await recordAttempts([])).toBe(0);
    const batch = Array.from({ length: 60 }, (_, i): AttemptInput => ({ userId: u, questionId: `m${i}`, certId: "c", domainId: "d", taskId: "t", selected: ["A"], correct: i % 2 === 0, ms: 99_999_999, mode: "mock", sessionId: "mock-1" }));
    expect(await recordAttempts(batch)).toBe(60);
    const stored = await (await getDb()).select().from(questionAttempts).where(eq(questionAttempts.userId, u));
    expect(stored).toHaveLength(60);
    expect(stored.every((r) => r.ms === 60 * 60 * 1000)).toBe(true); // clamped like single inserts
  });
});

describe("getQuestionMap memo", () => {
  const original = process.env.CONTENT_DIR;
  afterEach(() => {
    process.env.CONTENT_DIR = original;
  });

  it("returns the same map until the content changes, then rebuilds", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "content-"));
    fs.cpSync(path.resolve("content/_sample"), dir, { recursive: true });
    process.env.CONTENT_DIR = dir;
    const t = 10_000_000_000;
    const a = getQuestionMap(t);
    expect(getQuestionMap(t + 1)).toBe(a);
    // Past the recheck window with nothing changed: still the same instance.
    expect(getQuestionMap(t + QUESTION_MAP_RECHECK_MS + 1)).toBe(a);

    const file = path.join(dir, "questions/foundations/d1-agentic.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.questions[0].stem = "Edited stem";
    fs.writeFileSync(file, JSON.stringify(data));
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(file, future, future);

    // Within the window the old map is served; after it, the edit shows up.
    expect(getQuestionMap(t + QUESTION_MAP_RECHECK_MS + 2)).toBe(a);
    const b = getQuestionMap(t + 3 * QUESTION_MAP_RECHECK_MS);
    expect(b).not.toBe(a);
    expect(b.get(data.questions[0].id)?.stem).toBe("Edited stem");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("switches immediately when the content root changes", () => {
    const t = 20_000_000_000;
    const a = getQuestionMap(t);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "content-"));
    fs.cpSync(path.resolve("content/_sample"), dir, { recursive: true });
    process.env.CONTENT_DIR = dir;
    expect(getQuestionMap(t + 1)).not.toBe(a);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("restoreTicks (checklist ticks)", () => {
  const items = ["Bring ID", "Test webcam", "Clear desk"];
  it("reads text keys as-is", () => {
    expect(restoreTicks(["Test webcam"], items)).toEqual({ ticked: new Set(["Test webcam"]), migrated: false });
  });
  it("maps legacy index saves onto the current list and asks for a re-save", () => {
    expect(restoreTicks([0, 2], items)).toEqual({ ticked: new Set(["Bring ID", "Clear desk"]), migrated: true });
  });
  it("drops out-of-range or malformed entries", () => {
    expect(restoreTicks([7, -1, 1.5, null, "Bring ID"], items)).toEqual({ ticked: new Set(["Bring ID"]), migrated: true });
    expect(restoreTicks({ nope: 1 }, items)).toEqual({ ticked: new Set(), migrated: false });
  });
});
