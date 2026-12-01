import { describe, expect, it } from "vitest";
import { filterInsights, type InsightsFile } from "./content-types";
import { getInsights } from "./content";

const p = (id: string, certIds?: string[]) => ({ id, title: id, body: "b", example: "e", ...(certIds ? { certIds } : {}) });

const file: InsightsFile = {
  candidateReports: [{ source: "s", url: "", cert: "foundations", summary: "x", tips: [] }],
  mindsetPrinciples: [p("global"), p("empty", []), p("dev", ["developer"]), p("both", ["developer", "associate"])],
  examDayChecklist: ["Global check", { text: "Dev check", certIds: ["developer"] }, { text: "Unscoped object" }],
  commonMistakes: ["Global mistake", { text: "Assoc mistake", certIds: ["associate"] }],
};

describe("filterInsights", () => {
  it("keeps global items plus the active cert's", () => {
    const dev = filterInsights(file, "developer");
    expect(dev.mindsetPrinciples.map((x) => x.id)).toEqual(["global", "empty", "dev", "both"]);
    expect(dev.examDayChecklist).toEqual(["Global check", "Dev check", "Unscoped object"]);
    expect(dev.commonMistakes).toEqual(["Global mistake"]);
  });

  it("hides other certs' items", () => {
    const f = filterInsights(file, "foundations");
    expect(f.mindsetPrinciples.map((x) => x.id)).toEqual(["global", "empty"]);
    expect(f.examDayChecklist).toEqual(["Global check", "Unscoped object"]);
    expect(f.commonMistakes).toEqual(["Global mistake"]);
  });

  it("shows only global items with no active cert", () => {
    for (const c of [undefined, null, ""]) {
      const r = filterInsights(file, c);
      expect(r.mindsetPrinciples.map((x) => x.id)).toEqual(["global", "empty"]);
      expect(r.commonMistakes).toEqual(["Global mistake"]);
    }
  });

  it("drops malformed entries and tolerates missing sections", () => {
    const messy = {
      mindsetPrinciples: [null, { title: "no id" }, p("ok")],
      examDayChecklist: ["", "  ", 42, { text: 3 }, { certIds: ["developer"] }, "kept"],
      commonMistakes: "not a list",
    } as unknown as Partial<InsightsFile>;
    const r = filterInsights(messy, "developer");
    expect(r.mindsetPrinciples.map((x) => x.id)).toEqual(["ok"]);
    expect(r.examDayChecklist).toEqual(["kept"]);
    expect(r.commonMistakes).toEqual([]);
    expect(r.candidateReports).toEqual([]);
    expect(filterInsights({}, "x")).toEqual({ candidateReports: [], mindsetPrinciples: [], examDayChecklist: [], commonMistakes: [] });
  });

  it("treats a non-array certIds as global", () => {
    const r = filterInsights({ mindsetPrinciples: [{ ...p("odd"), certIds: "developer" as unknown as string[] }] }, "associate");
    expect(r.mindsetPrinciples).toHaveLength(1);
  });
});

describe("getInsights", () => {
  it("loads the sample content as plain strings", () => {
    const r = getInsights("foundations");
    expect(Array.isArray(r.examDayChecklist)).toBe(true);
    expect(r.examDayChecklist.every((x) => typeof x === "string")).toBe(true);
    expect(r.commonMistakes.every((x) => typeof x === "string")).toBe(true);
  });
});
