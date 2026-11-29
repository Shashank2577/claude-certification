// Content gate: a port of the content team's validate.py, run against the real content/ folder
// (not the CONTENT_DIR fixtures the other tests use). Thresholds live in the constants below.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.join(process.cwd(), "content");

/** Distinct, non-overlapping full mocks each domain must support. */
const MIN_DISTINCT_MOCKS = 8;
/** Questions each task statement (objective / skill) must have. */
const MIN_QUESTIONS_PER_TASK = 12;
/** Max share of single-answer items whose key is the longest option. */
const MAX_KEY_LONGEST_SHARE = 0.35;
/** Max raw score from always picking the longest option(s). */
const MAX_PICK_LONGEST_SCORE = 0.35;
/** Max mean ratio of key length to mean distractor length (single-answer items). */
const MAX_KEY_LENGTH_RATIO = 1.15;
/** Allowed share of "choose TWO" items whose keys are adjacent letters. */
const CHOOSE_TWO_ADJACENT_RANGE = [0.2, 0.55] as const;
/** Key-letter balance on single-answer items: no letter above MAX, none below MIN. */
const MAX_LETTER_SHARE = 0.32;
const MIN_LETTER_SHARE = 0.18;
/** Domain weights must sum to 100 within this tolerance. */
const WEIGHT_SUM_TOLERANCE = 0.05;
const REQUIRED_FIELDS = ["stem", "explanation", "whyWrong", "difficulty", "mindset", "taskStatementId"] as const;

interface Option {
  id: string;
  text: string;
}
interface Question {
  id: string;
  taskStatementId: string;
  options: Option[];
  correct: string[];
  whyWrong?: Record<string, string>;
  difficulty?: number;
  [k: string]: unknown;
}
interface Domain {
  id: string;
  weight: number;
  taskStatements: { id: string; weight?: number }[];
}
interface Cert {
  id: string;
  examInfo: { questionCount: number; scoredCount?: number; durationMinutes: number };
  domains: Domain[];
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

function listJson(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

/** Python len(): code points, not UTF-16 units. */
const len = (s: string) => [...s].length;

function domainQuestionFiles(certId: string, domainId: string): string[] {
  const dir = path.join(ROOT, "questions", certId);
  const esc = domainId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${esc}(\\.part-\\d+)?\\.json$`);
  return listJson(dir)
    .filter((f) => re.test(path.basename(f)))
    .sort();
}

function questionsIn(file: string): Question[] {
  const data = readJson<{ questions?: Question[] }>(file);
  return Array.isArray(data.questions) ? data.questions : [];
}

const certs: Cert[] = fs.existsSync(path.join(ROOT, "certs.json")) ? readJson<Cert[]>(path.join(ROOT, "certs.json")) : [];

describe("content: every JSON file parses", () => {
  it("has no malformed JSON under content/", () => {
    const bad: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".json")) {
          try {
            JSON.parse(fs.readFileSync(p, "utf8"));
          } catch (err) {
            bad.push(`${path.relative(ROOT, p)}: ${(err as Error).message}`);
          }
        }
      }
    };
    walk(ROOT);
    expect(bad).toEqual([]);
  });
});

describe("content: global ids", () => {
  it("question ids are unique across all certs", () => {
    const seen = new Map<string, number>();
    for (const dir of fs.readdirSync(path.join(ROOT, "questions"), { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const f of listJson(path.join(ROOT, "questions", dir.name))) for (const q of questionsIn(f)) seen.set(q.id, (seen.get(q.id) ?? 0) + 1);
    }
    expect([...seen].filter(([, n]) => n > 1).map(([id]) => id)).toEqual([]);
  });

  it("cert ids are unique", () => {
    const ids = certs.map((c) => c.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

for (const cert of certs) {
  describe(`content: ${cert.id}`, () => {
    const scored = cert.examInfo.scoredCount ?? cert.examInfo.questionCount;
    const domains = cert.domains.map((d) => {
      const qs = domainQuestionFiles(cert.id, d.id).flatMap(questionsIn);
      const modFile = path.join(ROOT, "modules", cert.id, `${d.id}.json`);
      const fcFile = path.join(ROOT, "flashcards", cert.id, `${d.id}.json`);
      const lessons = fs.existsSync(modFile) ? (readJson<{ lessons?: { id: string; taskStatementIds?: string[] }[] }>(modFile).lessons ?? []) : null;
      const cards = fs.existsSync(fcFile) ? (readJson<{ cards?: { id: string }[] }>(fcFile).cards ?? []) : null;
      return { d, qs, lessons, cards };
    });
    const all = domains.flatMap((x) => x.qs);

    it("exam info and weights are consistent", () => {
      const fails: string[] = [];
      const sum = cert.domains.reduce((s, d) => s + d.weight, 0);
      if (Math.abs(sum - 100) > WEIGHT_SUM_TOLERANCE) fails.push(`weights sum ${sum}`);
      const { questionCount, scoredCount, durationMinutes } = cert.examInfo;
      if (!(questionCount > 0)) fails.push(`questionCount ${questionCount}`);
      if (!(durationMinutes > 0)) fails.push(`durationMinutes ${durationMinutes}`);
      if (scoredCount !== undefined && !(scoredCount > 0 && scoredCount <= questionCount)) fails.push(`scoredCount ${scoredCount} vs questionCount ${questionCount}`);
      const domainIds = cert.domains.map((d) => d.id);
      if (new Set(domainIds).size !== domainIds.length) fails.push("duplicate domain ids");
      for (const d of cert.domains) {
        const tids = d.taskStatements.map((t) => t.id);
        if (new Set(tids).size !== tids.length) fails.push(`${d.id}: duplicate task ids`);
        for (const t of d.taskStatements) {
          if (t.weight !== undefined && !(typeof t.weight === "number" && t.weight > 0)) fails.push(`${d.id} task ${t.id}: weight ${t.weight}`);
        }
      }
      expect(fails).toEqual([]);
    });

    it("every domain has a module and a flashcard file, with unique ids", () => {
      const fails: string[] = [];
      const lessonIds = new Set<string>();
      const cardIds = new Set<string>();
      for (const { d, lessons, cards } of domains) {
        if (lessons === null) fails.push(`${d.id}: no module file`);
        if (cards === null) fails.push(`${d.id}: no flashcard file`);
        for (const l of lessons ?? []) {
          if (lessonIds.has(l.id)) fails.push(`duplicate lesson id ${l.id}`);
          lessonIds.add(l.id);
        }
        for (const c of cards ?? []) {
          if (cardIds.has(c.id)) fails.push(`duplicate flashcard id ${c.id}`);
          cardIds.add(c.id);
        }
      }
      expect(fails).toEqual([]);
    });

    it("every content file is loadable and belongs to one of the cert's domains", () => {
      const fails: string[] = [];
      const ids = new Set(cert.domains.map((d) => d.id));
      // The loader only reads <domain>.json and <domain>.part-<number>.json.
      for (const f of listJson(path.join(ROOT, "questions", cert.id))) {
        const m = /^([a-z0-9-]+)(\.part-\d+)?\.json$/.exec(path.basename(f));
        if (!m) fails.push(`non-loadable file name (app needs <domain>.part-<number>.json): questions/${cert.id}/${path.basename(f)}`);
        else if (!ids.has(m[1])) fails.push(`questions/${cert.id}/${path.basename(f)}: no such domain (orphaned after a restructure?)`);
      }
      for (const kind of ["modules", "flashcards"]) {
        for (const f of listJson(path.join(ROOT, kind, cert.id))) {
          if (!ids.has(path.basename(f, ".json"))) fails.push(`${kind}/${cert.id}/${path.basename(f)}: no such domain`);
        }
      }
      expect(fails).toEqual([]);
    });

    it(`volume: each domain supports ${MIN_DISTINCT_MOCKS} distinct mocks and each task has ${MIN_QUESTIONS_PER_TASK}+ questions`, () => {
      const fails: string[] = [];
      for (const { d, qs } of domains) {
        const need = Math.ceil((MIN_DISTINCT_MOCKS * scored * d.weight) / 100);
        if (qs.length < need) fails.push(`${d.id}: ${qs.length} questions < ${need} needed for ${MIN_DISTINCT_MOCKS} distinct mocks`);
        const per = new Map<string, number>();
        for (const q of qs) per.set(q.taskStatementId, (per.get(q.taskStatementId) ?? 0) + 1);
        for (const t of d.taskStatements) {
          if ((per.get(t.id) ?? 0) < MIN_QUESTIONS_PER_TASK) fails.push(`${d.id} task ${t.id}: only ${per.get(t.id) ?? 0} questions (<${MIN_QUESTIONS_PER_TASK})`);
        }
      }
      expect(fails).toEqual([]);
    });

    it("references are valid: question and lesson task ids exist, every task has a lesson", () => {
      const fails: string[] = [];
      for (const { d, qs, lessons } of domains) {
        const tids = new Set(d.taskStatements.map((t) => t.id));
        const lt = new Set((lessons ?? []).flatMap((l) => l.taskStatementIds ?? []));
        for (const t of tids) if (!lt.has(t)) fails.push(`${d.id} task ${t}: no lesson`);
        for (const t of new Set(qs.map((q) => q.taskStatementId))) if (!tids.has(t)) fails.push(`${d.id}: questions reference unknown task ${t}`);
        for (const t of lt) if (!tids.has(t)) fails.push(`${d.id}: lessons reference unknown task ${t}`);
      }
      expect(fails).toEqual([]);
    });

    it("question schema: options, keys, required fields, whyWrong for every distractor", () => {
      const fails: string[] = [];
      for (const q of all) {
        const opts = (q.options ?? []).map((o) => o.id);
        const correct = Array.isArray(q.correct) ? q.correct : [];
        if (new Set(opts).size !== opts.length) fails.push(`${q.id}: duplicate option ids`);
        if (correct.length === 0 || !correct.every((c) => opts.includes(c))) fails.push(`${q.id}: correct not in options`);
        if (correct.length === 1 && opts.length !== 4) fails.push(`${q.id}: single-answer must have 4 options`);
        if (correct.length === 2 && opts.length !== 5) fails.push(`${q.id}: choose-two must have 5 options`);
        if (correct.length > 2) fails.push(`${q.id}: more than two keys`);
        for (const k of REQUIRED_FIELDS) {
          const v = q[k];
          if (v === undefined || v === null || v === "" || (typeof v === "object" && Object.keys(v as object).length === 0)) fails.push(`${q.id}: missing ${k}`);
        }
        if (q.difficulty !== undefined && ![1, 2, 3].includes(q.difficulty)) fails.push(`${q.id}: difficulty ${q.difficulty}`);
        const missing = opts.filter((o) => !correct.includes(o) && !(q.whyWrong && o in q.whyWrong)).sort();
        if (missing.length) fails.push(`${q.id}: whyWrong missing ${missing.join(",")}`);
      }
      expect(fails).toEqual([]);
    });

    it("answer cues are gone (length, letters, choose-two adjacency)", () => {
      const fails: string[] = [];
      const lengths = (q: Question) => q.options.map((o) => ({ id: o.id, n: len(o.text) }));
      const single = all.filter((q) => q.correct?.length === 1);
      const multi = all.filter((q) => q.correct?.length === 2);

      // First longest option wins ties (Python max()).
      const longestId = (q: Question) => lengths(q).reduce((best, x) => (x.n > best.n ? x : best)).id;
      const keyLongest = single.filter((q) => longestId(q) === q.correct[0]).length / Math.max(1, single.length);
      // Stable sort, longest first, take as many as there are keys.
      const pickLongest =
        all.filter((q) => {
          const top = [...lengths(q)].sort((a, b) => b.n - a.n).slice(0, q.correct.length).map((x) => x.id);
          return top.length === q.correct.length && top.every((id) => q.correct.includes(id));
        }).length / Math.max(1, all.length);
      const ratio = single.length
        ? single.reduce((s, q) => {
            const ls = lengths(q);
            const key = ls.find((x) => x.id === q.correct[0])!.n;
            const others = ls.filter((x) => x.id !== q.correct[0]);
            return s + key / (others.reduce((t, x) => t + x.n, 0) / others.length);
          }, 0) / single.length
        : 1;
      const letters = new Map<string, number>();
      for (const q of single) letters.set(q.correct[0], (letters.get(q.correct[0]) ?? 0) + 1);
      const adjacent = multi.filter((q) => Math.abs(q.correct[0].charCodeAt(0) - q.correct[1].charCodeAt(0)) === 1).length / Math.max(1, multi.length);

      const pct = (x: number) => `${Math.round(x * 100)}%`;
      if (keyLongest > MAX_KEY_LONGEST_SHARE) fails.push(`key is longest option in ${pct(keyLongest)} of single-answer items`);
      if (pickLongest > MAX_PICK_LONGEST_SCORE) fails.push(`pick-longest strategy scores ${pct(pickLongest)}`);
      if (ratio > MAX_KEY_LENGTH_RATIO) fails.push(`key/distractor length ratio ${ratio.toFixed(2)}`);
      if (multi.length && (adjacent < CHOOSE_TWO_ADJACENT_RANGE[0] || adjacent > CHOOSE_TWO_ADJACENT_RANGE[1])) fails.push(`choose-two adjacent-letter rate ${pct(adjacent)}`);
      if (single.length) {
        const max = Math.max(...letters.values()) / single.length;
        const min = Math.min(...["A", "B", "C", "D"].map((l) => letters.get(l) ?? 0)) / single.length;
        if (max > MAX_LETTER_SHARE || min < MIN_LETTER_SHARE) fails.push(`answer letters unbalanced ${JSON.stringify(Object.fromEntries(letters))}`);
      }
      expect(fails).toEqual([]);
    });
  });
}
