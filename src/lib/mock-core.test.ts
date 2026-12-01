import { describe, expect, it } from "vitest";
import { domainTargets, matchScenario, sampleMockQuestions, sampleScenarioMock, sanitizeMockState, scoreMock, type SampleDomain, type SampleQuestion } from "./mock-core";

const qs = [
  ...Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, domainId: "a" })),
  ...Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, domainId: "b" })),
];
const domains = [
  { id: "a", name: "A", weight: 70 },
  { id: "b", name: "B", weight: 30 },
];

describe("sampleMockQuestions", () => {
  it("samples proportionally to domain weight", () => {
    const ids = sampleMockQuestions(qs, domains, 10, { random: () => 0.42 });
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
    expect(ids.filter((id) => id.startsWith("a"))).toHaveLength(7);
  });

  it("uses the whole bank when it is smaller than the exam", () => {
    expect(sampleMockQuestions(qs, domains, 60)).toHaveLength(20);
  });
});

describe("scoreMock", () => {
  const map = new Map([
    ["a0", { correct: ["A"], domainId: "a" }],
    ["a1", { correct: ["B", "C"], domainId: "a" }],
    ["b0", { correct: ["D"], domainId: "b" }],
  ]);
  const base = { questionIds: ["a0", "a1", "b0"], answers: {}, flags: [], timeMs: {}, currentIndex: 0 };

  it("requires exact matches for multi-select and scales the score", () => {
    const r = scoreMock({ ...base, answers: { a0: ["A"], a1: ["B"], b0: ["D"] } }, map, domains, 720);
    expect(r.correct).toBe(2);
    expect(r.score).toBe(700);
    expect(r.passed).toBe(false);
    expect(r.breakdown).toEqual([
      { domainId: "a", name: "A", weight: 70, total: 2, correct: 1 },
      { domainId: "b", name: "B", weight: 30, total: 1, correct: 1 },
    ]);
  });

  it("passes at or above the pass mark", () => {
    const r = scoreMock({ ...base, answers: { a0: ["A"], a1: ["C", "B"], b0: ["D"] } }, map, domains, 720);
    expect(r.score).toBe(1000);
    expect(r.passed).toBe(true);
  });
});

describe("sanitizeMockState", () => {
  it("drops unknown questions, options and flags", () => {
    const opts = new Map([["a0", new Set(["A", "B"])]]);
    const base = { questionIds: ["a0"], answers: {}, flags: [], timeMs: {}, currentIndex: 0 };
    const s = sanitizeMockState({ answers: { a0: ["A", "Z", "A"], x: ["A"] }, flags: ["a0", "x"], currentIndex: 9, timeMs: { a0: -5 } }, base, opts);
    expect(s.answers).toEqual({ a0: ["A"] });
    expect(s.flags).toEqual(["a0"]);
    expect(s.currentIndex).toBe(0);
    expect(s.timeMs.a0).toBe(0);
  });
});

describe("scenario mocks", () => {
  const scenarios = [
    { id: "s1", title: "Customer Support Resolution Agent", description: "Returns, billing disputes and account issues." },
    { id: "s2", title: "Code Generation with Claude Code", description: "Code generation, refactoring, debugging and documentation." },
    { id: "s5", title: "Claude Code for Continuous Integration", description: "CI/CD pipeline that reviews pull requests and generates tests." },
  ];

  it("matches free-text scenarios to scenario ids", () => {
    expect(matchScenario("Scenario: Customer Support Resolution Agent. You are...", scenarios)).toBe("s1");
    expect(matchScenario("Your team uses Claude Code for code generation and refactoring.", scenarios)).toBe("s2");
    expect(matchScenario("You are integrating Claude Code into a CI/CD pipeline that reviews pull requests.", scenarios)).toBe("s5");
    expect(matchScenario("Something about the weather.", scenarios)).toBeNull();
    expect(matchScenario(undefined, scenarios)).toBeNull();
  });

  const bank = [
    ...["a", "b", "c", "d", "e"].flatMap((s) => Array.from({ length: 6 }, (_, i) => ({ id: `${s}${i}`, domainId: "x", scenarioId: s }))),
    ...Array.from({ length: 10 }, (_, i) => ({ id: `n${i}`, domainId: "y", scenarioId: null })),
  ];

  it("draws from exactly four scenarios, grouped together", () => {
    // Domain x holds every scenario question; y (untagged only) gets its weighted share too.
    const ids = sampleScenarioMock(bank, [{ id: "x", weight: 3 }, { id: "y", weight: 1 }], 20, { random: () => 0.3 })!;
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
    const groups = ids.map((id) => id[0]);
    expect(new Set(groups.filter((g) => g !== "n")).size).toBe(4);
    // Grouped: each scenario's questions are contiguous, untagged ones come last.
    const runs = groups.filter((g, i) => i === 0 || groups[i - 1] !== g);
    expect(runs).toHaveLength(5);
    expect(runs[4]).toBe("n");
    expect(groups.filter((g) => g === "n")).toHaveLength(5);
  });

  it("tops up from other questions when the chosen scenarios run short", () => {
    const ids = sampleScenarioMock(bank, [{ id: "x", weight: 1 }, { id: "y", weight: 1 }], 30, { random: () => 0.3 })!;
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
  });

  it("returns null when fewer than four scenarios have questions", () => {
    expect(sampleScenarioMock(bank.filter((q) => q.scenarioId !== "a" && q.scenarioId !== "b"), [{ id: "x", weight: 1 }], 10)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Helpers for the sampling tests below.

/** Deterministic PRNG (mulberry32) so failures reproduce. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function make<E extends object = object>(domainId: string, taskId: string, n: number, extra?: E): ({ id: string; domainId: string; taskStatementId: string } & E)[] {
  return Array.from({ length: n }, (_, i) => ({ id: `${domainId}.${taskId}.${i}`, domainId, taskStatementId: taskId, ...(extra ?? ({} as E)) }));
}
const tagged = (scenarioId: string | null) => ({ scenarioId });

const countBy = <T>(list: readonly T[], key: (x: T) => string) => list.reduce<Record<string, number>>((m, x) => ((m[key(x)] = (m[key(x)] ?? 0) + 1), m), {});

describe("sampleMockQuestions: domain mix", () => {
  const ds: SampleDomain[] = [
    { id: "d1", weight: 18 },
    { id: "d2", weight: 22 },
    { id: "d3", weight: 20 },
    { id: "d4", weight: 15 },
    { id: "d5", weight: 25 },
  ];
  const bank = ds.flatMap((d) => make(d.id, "t", 100));
  const byId = new Map(bank.map((q) => [q.id, q]));

  it("matches allocateByWeight exactly for 70 items, whatever the seed", () => {
    const want = domainTargets(bank, ds, 70);
    expect(Object.values(want).reduce((a, b) => a + b, 0)).toBe(70);
    for (let seed = 1; seed <= 25; seed++) {
      const ids = sampleMockQuestions(bank, ds, 70, { random: rng(seed) });
      expect(ids).toHaveLength(70);
      expect(new Set(ids).size).toBe(70);
      expect(countBy(ids, (id) => byId.get(id)!.domainId)).toEqual(want);
    }
  });

  it("ignores questions whose domain the cert does not list", () => {
    const ids = sampleMockQuestions([...bank, ...make("retired", "t", 50)], ds, 70, { random: rng(3) });
    expect(ids.some((id) => id.startsWith("retired"))).toBe(false);
    expect(ids).toHaveLength(70);
  });

  it("returns nothing for an empty bank or a zero count", () => {
    expect(sampleMockQuestions([], ds, 70)).toEqual([]);
    expect(sampleMockQuestions(bank, ds, 0)).toEqual([]);
  });

  it("keeps the domain mix exact when earlier mocks have been seen", () => {
    const seen = new Map(bank.filter((_, i) => i % 3 === 0).map((q, i) => [q.id, i]));
    const ids = sampleMockQuestions(bank, ds, 70, { random: rng(9), seen });
    expect(countBy(ids, (id) => byId.get(id)!.domainId)).toEqual(domainTargets(bank, ds, 70));
  });
});

describe("sampleMockQuestions: skills inside a domain", () => {
  const tasks = (weights: (number | undefined)[]) => weights.map((w, i) => ({ id: `t${i + 1}`, ...(w === undefined ? {} : { weight: w }) }));
  const tasksOf = (ids: string[]) => countBy(ids, (id) => id.split(".")[1]);

  it("allocates in proportion to task weights when every task has one", () => {
    const d: SampleDomain = { id: "d", weight: 1, taskStatements: tasks([3, 1]) };
    const bank = [...make("d", "t1", 40), ...make("d", "t2", 40)];
    for (let seed = 1; seed <= 10; seed++) {
      expect(tasksOf(sampleMockQuestions(bank, [d], 8, { random: rng(seed) }))).toEqual({ t1: 6, t2: 2 });
    }
  });

  it("handles fractional percent weights (Developer-style 7.4 / 3.8)", () => {
    const d: SampleDomain = { id: "d", weight: 1, taskStatements: tasks([7.4, 3.8, 3.8]) };
    const bank = ["t1", "t2", "t3"].flatMap((t) => make("d", t, 30));
    const got = tasksOf(sampleMockQuestions(bank, [d], 15, { random: rng(2) }));
    expect(got).toEqual({ t1: 7, t2: 4, t3: 4 });
  });

  it("treats derived equal-split weights (Developer: domain weight / skill count) like an even spread", () => {
    const split = 33.1 / 4;
    const d: SampleDomain = { id: "d", weight: 33.1, taskStatements: tasks([split, split, split, split]) };
    const even: SampleDomain = { id: "d", weight: 33.1, taskStatements: tasks([undefined, undefined, undefined, undefined]) };
    const bank = ["t1", "t2", "t3", "t4"].flatMap((t) => make("d", t, 20));
    for (const n of [8, 10, 23]) {
      expect(tasksOf(sampleMockQuestions(bank, [d], n, { random: rng(n) }))).toEqual(tasksOf(sampleMockQuestions(bank, [even], n, { random: rng(n) })));
    }
    expect(tasksOf(sampleMockQuestions(bank, [d], 8, { random: rng(1) }))).toEqual({ t1: 2, t2: 2, t3: 2, t4: 2 });
  });

  it("mixes weighted and unweighted domains in one cert", () => {
    const ds: SampleDomain[] = [
      { id: "w", weight: 50, taskStatements: tasks([3, 1]) },
      { id: "u", weight: 50, taskStatements: [{ id: "x" }, { id: "y" }] },
    ];
    const bank = [...make("w", "t1", 20), ...make("w", "t2", 20), ...make("u", "x", 20), ...make("u", "y", 20)];
    const got = sampleMockQuestions(bank, ds, 16, { random: rng(3) });
    expect(countBy(got, (id) => id.split(".").slice(0, 2).join("."))).toEqual({ "w.t1": 6, "w.t2": 2, "u.x": 4, "u.y": 4 });
  });

  it("spreads evenly across tasks when weights are missing", () => {
    const d: SampleDomain = { id: "d", weight: 1, taskStatements: tasks([undefined, undefined, undefined]) };
    const bank = [...make("d", "t1", 50), ...make("d", "t2", 10), ...make("d", "t3", 10)];
    // A random draw would take ~70% from t1; an even spread takes 3 / 3 / 3.
    for (let seed = 1; seed <= 10; seed++) expect(tasksOf(sampleMockQuestions(bank, [d], 9, { random: rng(seed) }))).toEqual({ t1: 3, t2: 3, t3: 3 });
  });

  it("falls back to an even spread when only some tasks are weighted, or weights are not positive", () => {
    const bank = ["t1", "t2"].flatMap((t) => make("d", t, 20));
    for (const ws of [[5, undefined], [0, 4], [-1, 3], [Number.NaN, 2]] as (number | undefined)[][]) {
      const d: SampleDomain = { id: "d", weight: 1, taskStatements: tasks(ws) };
      expect(tasksOf(sampleMockQuestions(bank, [d], 10, { random: rng(4) }))).toEqual({ t1: 5, t2: 5 });
    }
  });

  it("gives a short task's seats to the other tasks", () => {
    const d: SampleDomain = { id: "d", weight: 1, taskStatements: tasks([1, 1]) };
    const bank = [...make("d", "t1", 2), ...make("d", "t2", 20)];
    expect(tasksOf(sampleMockQuestions(bank, [d], 10, { random: rng(5) }))).toEqual({ t1: 2, t2: 8 });
  });

  it("draws questions with unknown task ids only when the known tasks run out", () => {
    const d: SampleDomain = { id: "d", weight: 1, taskStatements: tasks([1]) };
    const plenty = [...make("d", "t1", 10), ...make("d", "zz", 10)];
    expect(tasksOf(sampleMockQuestions(plenty, [d], 6, { random: rng(6) }))).toEqual({ t1: 6 });
    const short = [...make("d", "t1", 2), ...make("d", "zz", 10)];
    expect(tasksOf(sampleMockQuestions(short, [d], 6, { random: rng(6) }))).toEqual({ t1: 2, zz: 4 });
  });

  it("works when the domain lists no task statements or questions have none", () => {
    const bank: SampleQuestion[] = Array.from({ length: 10 }, (_, i) => ({ id: `q${i}`, domainId: "d" }));
    expect(sampleMockQuestions(bank, [{ id: "d", weight: 1 }], 4, { random: rng(7) })).toHaveLength(4);
  });
});

describe("sampleMockQuestions: no repeats across mocks", () => {
  const ds: SampleDomain[] = [
    { id: "d1", weight: 60, taskStatements: [{ id: "a", weight: 2 }, { id: "b", weight: 1 }] },
    { id: "d2", weight: 40, taskStatements: [{ id: "c" }, { id: "e" }] },
  ];
  // Allocation for 30: d1 18 (a 12, b 6), d2 12 (c 6, e 6). Bank holds exactly 8 mocks' worth per task.
  const bank = [...make("d1", "a", 96), ...make("d1", "b", 48), ...make("d2", "c", 48), ...make("d2", "e", 48)];
  const byId = new Map(bank.map((q) => [q.id, q]));

  it("gives 8 consecutive mocks with zero repeats and the exact mix, then repeats the oldest first", () => {
    const seen = new Map<string, number>();
    const mocks: string[][] = [];
    for (let m = 0; m < 9; m++) {
      const ids = sampleMockQuestions(bank, ds, 30, { random: rng(100 + m), seen });
      expect(countBy(ids, (id) => byId.get(id)!.domainId)).toEqual({ d1: 18, d2: 12 });
      expect(countBy(ids, (id) => byId.get(id)!.taskStatementId)).toEqual({ a: 12, b: 6, c: 6, e: 6 });
      mocks.push(ids);
      for (const id of ids) seen.set(id, 1000 + m);
    }
    const first8 = mocks.slice(0, 8).flat();
    expect(new Set(first8).size).toBe(first8.length);
    // The 9th mock has no unseen questions left, so it reuses the least recently seen: mock 1's.
    expect(new Set(mocks[8])).toEqual(new Set(mocks[0]));
  });

  it("prefers unseen questions in another task over a repeat", () => {
    const d: SampleDomain = { id: "d", weight: 1, taskStatements: [{ id: "a" }, { id: "b" }] };
    const pool = [...make("d", "a", 4), ...make("d", "b", 10)];
    const seen = new Map(pool.filter((q) => q.taskStatementId === "a").map((q) => [q.id, 1]));
    const ids = sampleMockQuestions(pool, [d], 8, { random: rng(11), seen });
    expect(ids.every((id) => !seen.has(id))).toBe(true);
  });

  it("tops up with least-recently-seen only when the domain's unseen pool is short", () => {
    const d: SampleDomain = { id: "d", weight: 1 };
    const pool = make("d", "t", 6);
    const seen = new Map([
      [pool[0].id, 500],
      [pool[1].id, 100],
      [pool[2].id, 300],
      [pool[3].id, 200],
    ]);
    const ids = sampleMockQuestions(pool, [d], 4, { random: rng(12), seen });
    expect(new Set(ids)).toEqual(new Set([pool[4].id, pool[5].id, pool[1].id, pool[3].id]));
  });
});

describe("sampleScenarioMock: domain mix", () => {
  // Foundations-like: 5 domains, 6 scenarios, each scenario skewed to one or two domains, plus untagged items.
  const ds: SampleDomain[] = [
    { id: "d1", weight: 27 },
    { id: "d2", weight: 18 },
    { id: "d3", weight: 20 },
    { id: "d4", weight: 20 },
    { id: "d5", weight: 15 },
  ];
  const skew: Record<string, string[]> = { s1: ["d1"], s2: ["d1", "d2"], s3: ["d3"], s4: ["d3", "d5"], s5: ["d2"], s6: ["d1", "d5"] };
  const bank = [
    ...Object.entries(skew).flatMap(([s, doms]) => doms.flatMap((d) => make(d, s, 30, tagged(s)))),
    // d4 has no scenario-tagged questions at all, like the 37% untagged share in the audit.
    ...ds.flatMap((d) => make(d.id, "none", d.id === "d4" ? 60 : 12, tagged(null))),
  ];
  const byId = new Map(bank.map((q) => [q.id, q]));
  const want = domainTargets(bank, ds, 60);

  it("keeps every 4-of-6 scenario draw within one item of the weights (all 15 combinations)", () => {
    const combos = new Set<string>();
    for (let seed = 1; seed <= 400; seed++) {
      const ids = sampleScenarioMock(bank, ds, 60, { random: rng(seed) })!;
      expect(ids).toHaveLength(60);
      expect(new Set(ids).size).toBe(60);
      const got = countBy(ids, (id) => byId.get(id)!.domainId);
      for (const d of ds) {
        expect(Math.abs((got[d.id] ?? 0) - want[d.id])).toBeLessThanOrEqual(1);
        expect(Math.abs((got[d.id] ?? 0) - (60 * d.weight) / 100)).toBeLessThanOrEqual(1);
      }
      const used = [...new Set(ids.map((id) => byId.get(id)!.scenarioId).filter(Boolean))].sort();
      if (used.length === 4) combos.add(used.join(","));
    }
    expect(combos.size).toBe(15);
  });

  it("fills a domain with no tagged questions from untagged ones (D4 is never 3/60)", () => {
    const ids = sampleScenarioMock(bank, ds, 60, { random: rng(77) })!;
    const d4 = ids.filter((id) => byId.get(id)!.domainId === "d4");
    expect(d4).toHaveLength(want.d4);
    expect(d4.every((id) => byId.get(id)!.scenarioId === null)).toBe(true);
  });

  it("keeps scenario blocks contiguous and puts untagged questions last", () => {
    const ids = sampleScenarioMock(bank, ds, 60, { random: rng(5) })!;
    const keys = ids.map((id) => byId.get(id)!.scenarioId ?? "none");
    const runs = keys.filter((k, i) => i === 0 || keys[i - 1] !== k);
    expect(new Set(runs).size).toBe(runs.length);
    expect(runs[runs.length - 1]).toBe("none");
  });

  it("draws from scenarios that were not chosen only when chosen and untagged run short", () => {
    const thin = [
      ...["s1", "s2", "s3", "s4", "s5"].flatMap((s) => make("d1", s, 3, tagged(s))),
      ...make("d1", "none", 2, tagged(null)),
    ];
    const ids = sampleScenarioMock(thin, [{ id: "d1", weight: 1 }], 16, { random: rng(8) })!;
    expect(ids).toHaveLength(16);
    expect(new Set(ids.map((id) => thin.find((q) => q.id === id)!.scenarioId ?? "none")).size).toBe(6);
  });

  it("over 8 mocks reaches the untagged questions too", () => {
    const seen = new Map<string, number>();
    for (let m = 0; m < 8; m++) {
      for (const id of sampleScenarioMock(bank, ds, 60, { random: rng(300 + m), seen })!) seen.set(id, m);
    }
    const untagged = bank.filter((q) => q.scenarioId === null && q.domainId !== "d4");
    expect(untagged.filter((q) => seen.has(q.id)).length).toBeGreaterThan(untagged.length / 2);
  });

  it("prefers an unseen question from an undrawn scenario to a repeat", () => {
    const six = ["s1", "s2", "s3", "s4", "s5", "s6"].flatMap((s) => make("d1", s, 3, tagged(s)));
    const byId = new Map(six.map((q) => [q.id, q]));
    const seen = new Map<string, number>();
    // 18 questions, 6 per mock: three mocks must cover the bank with no repeat.
    for (let m = 0; m < 3; m++) {
      const ids = sampleScenarioMock(six, [{ id: "d1", weight: 1 }], 6, { random: rng(40 + m), seen })!;
      expect(ids.filter((id) => seen.has(id))).toEqual([]);
      for (const id of ids) seen.set(id, m);
    }
    expect(seen.size).toBe(18);
    // Contiguous blocks still hold when undrawn scenarios fill in.
    const ids = sampleScenarioMock(six, [{ id: "d1", weight: 1 }], 6, { random: rng(9) })!;
    const keys = ids.map((id) => byId.get(id)!.scenarioId);
    const runs = keys.filter((k, i) => i === 0 || keys[i - 1] !== k);
    expect(new Set(runs).size).toBe(runs.length);
  });

  it("gives 8 Foundations-style scenario mocks with no repeat while a domain has unseen questions", () => {
    const seen = new Map<string, number>();
    for (let m = 0; m < 8; m++) {
      const ids = sampleScenarioMock(bank, ds, 60, { random: rng(500 + m), seen })!;
      const got = countBy(ids, (id) => byId.get(id)!.domainId);
      for (const d of ds) {
        const unseenLeft = bank.filter((q) => q.domainId === d.id && !seen.has(q.id)).length;
        const repeats = ids.filter((id) => byId.get(id)!.domainId === d.id && seen.has(id)).length;
        expect(repeats).toBe(Math.max(0, (got[d.id] ?? 0) - unseenLeft));
      }
      expect(got).toEqual(want);
      for (const id of ids) seen.set(id, m);
    }
  });

  it("prefers an unseen untagged question to a repeat from a chosen scenario", () => {
    const small = [
      ...["s1", "s2", "s3", "s4"].flatMap((s) => make("d1", s, 2, tagged(s))),
      ...make("d1", "none", 4, tagged(null)),
    ];
    const seen = new Map(small.filter((q) => q.scenarioId).map((q) => [q.id, 1]));
    const ids = sampleScenarioMock(small, [{ id: "d1", weight: 1 }], 4, { random: rng(3), seen })!;
    expect(ids.every((id) => !seen.has(id))).toBe(true);
  });
});

describe("scoreMock with retired questions", () => {
  const map = new Map([
    ["a0", { correct: ["A"], domainId: "a" }],
    ["b0", { correct: ["D"], domainId: "b" }],
  ]);

  it("leaves retired ids out of the total instead of marking them wrong", () => {
    const r = scoreMock({ questionIds: ["a0", "gone", "b0"], answers: { a0: ["A"], gone: ["A"], b0: ["D"] }, flags: [], timeMs: {}, currentIndex: 0 }, map, domains, 720);
    expect(r.total).toBe(2);
    expect(r.correct).toBe(2);
    expect(r.score).toBe(1000);
    expect(r.perQuestion.map((p) => p.id)).toEqual(["a0", "b0"]);
  });

  it("scores an attempt whose questions were all retired as an empty mock", () => {
    const r = scoreMock({ questionIds: ["gone"], answers: {}, flags: [], timeMs: {}, currentIndex: 0 }, map, domains, 720);
    expect(r).toMatchObject({ total: 0, correct: 0, passed: false, breakdown: [] });
  });

  it("scores all 70 items of a 70-item mock", () => {
    const big = new Map<string, { correct: string[]; domainId: string }>(Array.from({ length: 70 }, (_, i) => [`q${i}`, { correct: ["A"], domainId: "a" }]));
    const answers = Object.fromEntries(Array.from({ length: 49 }, (_, i) => [`q${i}`, ["A"]]));
    const r = scoreMock({ questionIds: [...big.keys()], answers, flags: [], timeMs: {}, currentIndex: 0 }, big, domains, 720);
    expect(r.total).toBe(70);
    expect(r.correct).toBe(49);
    expect(r.score).toBe(730);
  });
});
