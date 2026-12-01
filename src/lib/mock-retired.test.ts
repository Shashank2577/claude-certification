// In-progress mocks holding question ids that were retired from the bank (CONTENT_DIR=content/_sample).
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getDb } from "./db";
import { questionAttempts } from "@/db/schema";
import { createUser } from "./repo/users";
import { createMockAttempt, getMockAttempt } from "./repo/mock";
import { finalizeMock, startMockAttempt } from "./mock-service";
import { getCertQuestions } from "./content";

beforeAll(async () => {
  await getDb();
});

const user = (email: string) => createUser({ email, name: "R", passwordHash: "x", role: "user" });

describe("finalizeMock with retired questions", () => {
  it("submits, leaves retired ids out of the total and records no attempt for them", async () => {
    const u = await user("retired-some@example.com");
    const [q] = getCertQuestions("foundations");
    expect(q).toBeDefined();
    const attempt = await createMockAttempt(u.id, "foundations", [q.id, "retired-xyz"], 60_000);
    const reward = await finalizeMock(u.id, attempt, { ...attempt.state, answers: { [q.id]: q.correct, "retired-xyz": ["A"] } });
    expect(reward).not.toBeNull();
    const done = (await getMockAttempt(u.id, attempt.id))!;
    expect(done.status).toBe("submitted");
    expect(done.total).toBe(1);
    expect(done.correct).toBe(1);
    expect(done.score).toBe(1000);
    const rows = await (await getDb()).select().from(questionAttempts).where(eq(questionAttempts.userId, u.id));
    expect(rows.map((r) => r.questionId)).toEqual([q.id]);
  });

  it("closes an attempt whose questions were all retired without crashing", async () => {
    const u = await user("retired-all@example.com");
    const attempt = await createMockAttempt(u.id, "foundations", ["gone-1", "gone-2"], 60_000);
    await finalizeMock(u.id, attempt);
    const done = (await getMockAttempt(u.id, attempt.id))!;
    expect(done).toMatchObject({ status: "submitted", total: 0, correct: 0, passed: false });
    expect(done.breakdown).toEqual([]);
  });

  it("closes an attempt for a cert that no longer exists", async () => {
    const u = await user("retired-cert@example.com");
    const attempt = await createMockAttempt(u.id, "no-such-cert", ["gone-1"], 60_000);
    await finalizeMock(u.id, attempt);
    expect((await getMockAttempt(u.id, attempt.id))!.status).toBe("submitted");
  });
});

describe("startMockAttempt", () => {
  it("avoids questions from the user's earlier mocks while unseen ones remain", async () => {
    const u = await user("no-repeat@example.com");
    const bank = getCertQuestions("foundations").length;
    const first = (await startMockAttempt(u.id, "foundations"))!;
    expect(first).not.toBeNull();
    await finalizeMock(u.id, first);
    const second = (await startMockAttempt(u.id, "foundations"))!;
    const overlap = second.state.questionIds.filter((id) => first.state.questionIds.includes(id)).length;
    // The sample bank is smaller than one exam, so overlap is forced only beyond what is unseen.
    expect(overlap).toBe(Math.max(0, second.state.questionIds.length - (bank - first.state.questionIds.length)));
  });

  it("returns null for an unknown cert", async () => {
    const u = await user("unknown-cert@example.com");
    expect(await startMockAttempt(u.id, "no-such-cert")).toBeNull();
  });
});
