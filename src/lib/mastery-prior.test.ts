import { describe, expect, it } from "vitest";
import { DEFAULT_CHANCE, domainMastery, guessChance } from "./scoring";
import { mockDurationMinutes } from "./mock-service";

describe("guessChance", () => {
  it("is 1 / C(options, keys)", () => {
    expect(guessChance(4, 1)).toBeCloseTo(0.25);
    expect(guessChance(5, 2)).toBeCloseTo(0.1);
    expect(guessChance(5, 1)).toBeCloseTo(0.2);
    expect(guessChance(6, 3)).toBeCloseTo(0.05);
  });

  it("falls back to the 25% default for malformed shapes", () => {
    for (const [n, k] of [[0, 0], [3, 4], [4, 0], [4.5, 1], [Number.NaN, 1]]) expect(guessChance(n, k)).toBe(DEFAULT_CHANCE);
  });
});

describe("domainMastery prior", () => {
  it("uses 25% with no attempts", () => {
    expect(domainMastery([])).toBeCloseTo(0.25);
  });

  it("starts a wrong 'choose TWO' answer nearer 10% than a wrong single answer", () => {
    const multi = domainMastery([{ correct: false, ageDays: 0, chance: 0.1 }]);
    const single = domainMastery([{ correct: false, ageDays: 0, chance: 0.25 }]);
    expect(multi).toBeCloseTo((0.1 * 4) / 5);
    expect(single).toBeCloseTo((0.25 * 4) / 5);
    expect(multi).toBeLessThan(single);
  });

  it("treats a missing chance (retired or legacy) as 25%", () => {
    expect(domainMastery([{ correct: true, ageDays: 0 }])).toBeCloseTo(domainMastery([{ correct: true, ageDays: 0, chance: 0.25 }]));
  });

  it("averages the prior across a mixed history and clamps nonsense chances", () => {
    const mixed = domainMastery([
      { correct: false, ageDays: 0, chance: 0.1 },
      { correct: false, ageDays: 0, chance: 0.25 },
    ]);
    expect(mixed).toBeCloseTo((0.175 * 4) / 6);
    expect(domainMastery([{ correct: false, ageDays: 0, chance: 7 }])).toBeCloseTo(4 / 5);
    expect(domainMastery([{ correct: false, ageDays: 0, chance: -1 }])).toBeCloseTo(0);
  });

  it("still converges to accuracy with many recent answers", () => {
    const many = Array.from({ length: 200 }, () => ({ correct: true, ageDays: 0, chance: 0.1 }));
    expect(domainMastery(many)).toBeGreaterThan(0.97);
  });
});

describe("mock duration follows examInfo", () => {
  it("gives the full 120 minutes for a full 70-item mock", () => {
    expect(mockDurationMinutes(120, 70, 70)).toBe(120);
  });
  it("scales down for a short bank and never below 5 minutes", () => {
    expect(mockDurationMinutes(120, 70, 35)).toBe(60);
    expect(mockDurationMinutes(120, 70, 1)).toBe(5);
  });
  it("ignores a zero question count", () => {
    expect(mockDurationMinutes(120, 0, 10)).toBe(120);
  });
});
