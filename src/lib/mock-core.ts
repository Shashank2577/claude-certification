// Pure mock-exam helpers: question sampling and scoring.
import { shuffle } from "./adaptive";
import { allocateByWeight, isCorrect, scaledScore } from "./scoring";
import type { MockDomainResult, MockState } from "./quiz-types";

export interface SampleQuestion {
  id: string;
  domainId: string;
  /** Used to spread draws across a domain's task statements. */
  taskStatementId?: string;
}

export interface SampleDomain {
  id: string;
  weight: number;
  /** When every task statement has a numeric `weight`, draws inside the domain follow it; otherwise they spread evenly. */
  taskStatements?: readonly { id: string; weight?: number }[];
}

export interface SampleOptions {
  random?: () => number;
  /**
   * questionId → when it was last shown in one of the user's mocks (epoch ms).
   * Unseen questions are always preferred; seen ones are drawn least-recently-seen first.
   */
  seen?: ReadonlyMap<string, number>;
}

/** Bucket for questions whose task id is not in the cert (content in flight): drawn only as overflow. */
const OTHER_TASK = "\u0000other";

function taskBuckets(domain: SampleDomain | undefined): { id: string; weight: number }[] {
  const ts = domain?.taskStatements ?? [];
  const weighted = ts.length > 0 && ts.every((t) => typeof t.weight === "number" && Number.isFinite(t.weight) && t.weight > 0);
  return [...ts.map((t) => ({ id: t.id, weight: weighted ? t.weight! : 1 })), { id: OTHER_TASK, weight: 0 }];
}

/**
 * Pick `n` questions from one domain's pool.
 * 1. Unseen questions first, spread across task statements by weight (or evenly). A task that runs
 *    out of unseen questions gives its seats to other tasks' unseen questions.
 * 2. Only when the whole pool has too few unseen questions, top up with seen ones, least recently seen first.
 * `rank` orders candidates within the unseen tier (lower first), e.g. chosen-scenario before untagged.
 */
function pickFromDomain<Q extends SampleQuestion>(
  pool: readonly Q[],
  n: number,
  domain: SampleDomain | undefined,
  opts: SampleOptions,
  rank: (q: Q) => number = () => 0,
): Q[] {
  if (n <= 0 || pool.length === 0) return [];
  const random = opts.random ?? Math.random;
  const seen = opts.seen ?? new Map<string, number>();
  const buckets = taskBuckets(domain);
  const known = new Set(buckets.map((b) => b.id));
  const byTask = new Map<string, Q[]>(buckets.map((b) => [b.id, []]));
  for (const q of pool) {
    const key = q.taskStatementId && known.has(q.taskStatementId) && q.taskStatementId !== OTHER_TASK ? q.taskStatementId : OTHER_TASK;
    byTask.get(key)!.push(q);
  }
  // Each task's queue: unseen (random, then by rank), then seen (oldest sighting first).
  const queues = new Map<string, { list: Q[]; unseen: number }>();
  for (const [id, qs] of byTask) {
    const mixed = shuffle(qs, random);
    const unseen = mixed.filter((q) => !seen.has(q.id)).sort((a, b) => rank(a) - rank(b));
    const old = mixed.filter((q) => seen.has(q.id)).sort((a, b) => seen.get(a.id)! - seen.get(b.id)!);
    queues.set(id, { list: [...unseen, ...old], unseen: unseen.length });
  }
  const fresh = allocateByWeight(
    buckets.map((b) => ({ id: b.id, weight: b.weight, available: queues.get(b.id)!.unseen })),
    n,
  );
  const freshTotal = Object.values(fresh).reduce((s, v) => s + v, 0);
  const extra =
    freshTotal < n
      ? allocateByWeight(
          buckets.map((b) => ({ id: b.id, weight: b.weight, available: queues.get(b.id)!.list.length - fresh[b.id] })),
          n - freshTotal,
        )
      : {};
  return buckets.flatMap((b) => queues.get(b.id)!.list.slice(0, fresh[b.id] + (extra[b.id] ?? 0)));
}

function groupByDomain<Q extends SampleQuestion>(questions: readonly Q[]): Map<string, Q[]> {
  const byDomain = new Map<string, Q[]>();
  for (const q of questions) {
    const list = byDomain.get(q.domainId) ?? [];
    list.push(q);
    byDomain.set(q.domainId, list);
  }
  return byDomain;
}

/** Seats per domain: exact largest-remainder split of `count` by weight, capped by the bank. */
export function domainTargets(questions: readonly SampleQuestion[], domains: readonly SampleDomain[], count: number): Record<string, number> {
  const byDomain = groupByDomain(questions);
  return allocateByWeight(
    domains.map((d) => ({ id: d.id, weight: d.weight, available: byDomain.get(d.id)?.length ?? 0 })),
    count,
  );
}

/**
 * Sample `count` question ids proportionally to domain weights, shuffled.
 * Inside each domain, draws follow task-statement weights and prefer questions not seen in earlier mocks.
 * Questions in domains the cert doesn't list are ignored.
 */
export function sampleMockQuestions(
  questions: readonly SampleQuestion[],
  domains: readonly SampleDomain[],
  count: number,
  opts: SampleOptions = {},
): string[] {
  const byDomain = groupByDomain(questions);
  const alloc = domainTargets(questions, domains, count);
  const picked = domains.flatMap((d) => pickFromDomain(byDomain.get(d.id) ?? [], alloc[d.id] ?? 0, d, opts).map((q) => q.id));
  return shuffle(picked, opts.random ?? Math.random);
}

const STOP = new Set(
  "a an and are as at be by for from has have in into is it its of on or that the this to using uses use with you your we our their they on its it's claude agent sdk system team build building built".split(" "),
);

function tokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9/+-]+/g, " ")
      .split(/[\s/]+/)
      .filter((t) => t.length > 1 && !STOP.has(t)),
  );
}

export interface ScenarioRef {
  id: string;
  title: string;
  description: string;
}

/**
 * Map a question's free-text scenario onto one of the cert's scenarios.
 * Exact title mentions win; otherwise distinctive title words count triple, description words once.
 * Returns null when nothing clearly matches.
 */
export function matchScenario(text: string | undefined, scenarios: readonly ScenarioRef[]): string | null {
  if (!text || scenarios.length === 0) return null;
  const lower = text.toLowerCase();
  const byTitle = scenarios.find((sc) => lower.includes(sc.title.toLowerCase()));
  if (byTitle) return byTitle.id;
  const words = tokens(text);
  const scored = scenarios
    .map((sc) => {
      let score = 0;
      for (const t of tokens(sc.title)) if (words.has(t)) score += 3;
      for (const t of tokens(sc.description)) if (words.has(t)) score += 1;
      return { id: sc.id, score };
    })
    .sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  if (!best || best.score < 4) return null;
  if (second && best.score - second.score < 2) return null;
  return best.id;
}

export const MOCK_SCENARIOS = 4;

/**
 * Real-exam style: pick `MOCK_SCENARIOS` scenarios at random and present questions in scenario blocks.
 * The domain mix is fixed first (same exact split as `sampleMockQuestions`), so which scenarios are
 * drawn never skews it. Each domain's seats are filled from unseen questions first, then seen ones
 * (least recently seen first). Within each tier: chosen scenarios, then questions with no scenario,
 * then the scenarios not drawn.
 * Order: one contiguous block per scenario (chosen ones first), then the questions with no scenario.
 * Returns null when too few scenarios have questions, so callers fall back to domain sampling.
 */
export function sampleScenarioMock(
  questions: readonly (SampleQuestion & { scenarioId: string | null })[],
  domains: readonly SampleDomain[],
  count: number,
  opts: SampleOptions = {},
): string[] | null {
  const random = opts.random ?? Math.random;
  const scenarioIds = [...new Set(questions.map((q) => q.scenarioId).filter((s): s is string => !!s))].sort();
  if (scenarioIds.length < MOCK_SCENARIOS) return null;
  const chosen = shuffle(scenarioIds, random).slice(0, MOCK_SCENARIOS);
  const chosenSet = new Set(chosen);
  const byDomain = groupByDomain(questions);
  const alloc = domainTargets(questions, domains, count);
  type Q = (typeof questions)[number];
  const picked: Q[] = [];
  for (const d of domains) {
    const pool = byDomain.get(d.id) ?? [];
    const want = alloc[d.id] ?? 0;
    // Unseen before seen, always. Within each, chosen scenarios outrank untagged questions ("near"),
    // and both come before the scenarios not drawn ("far").
    const seen = opts.seen ?? new Map<string, number>();
    const isNear = (q: Q) => !q.scenarioId || chosenSet.has(q.scenarioId);
    const tiers = [
      pool.filter((q) => !seen.has(q.id) && isNear(q)),
      pool.filter((q) => !seen.has(q.id) && !isNear(q)),
      pool.filter((q) => seen.has(q.id) && isNear(q)),
      pool.filter((q) => seen.has(q.id) && !isNear(q)),
    ];
    let left = want;
    for (const tier of tiers) {
      const got = pickFromDomain(tier, left, d, opts, (q) => (q.scenarioId ? 0 : 1));
      picked.push(...got);
      left -= got.length;
    }
  }
  const order = [...chosen, ...scenarioIds.filter((s) => !chosenSet.has(s))];
  const blocks = order.map((s) => shuffle(picked.filter((q) => q.scenarioId === s), random));
  const loose = shuffle(picked.filter((q) => !q.scenarioId), random);
  return [...blocks.flat(), ...loose].map((q) => q.id);
}

export interface MockScore {
  correct: number;
  total: number;
  score: number;
  passed: boolean;
  breakdown: MockDomainResult[];
  perQuestion: { id: string; correct: boolean }[];
}

export function scoreMock(
  state: MockState,
  questions: ReadonlyMap<string, { correct: string[]; domainId: string }>,
  domains: readonly { id: string; name: string; weight: number }[],
  passingScore: number,
): MockScore {
  // Questions retired from the bank since the mock started are left out rather than marked wrong.
  const perQuestion = state.questionIds.flatMap((id) => {
    const q = questions.get(id);
    return q ? [{ id, correct: isCorrect(state.answers[id] ?? [], q.correct) }] : [];
  });
  const correct = perQuestion.filter((p) => p.correct).length;
  const total = perQuestion.length;
  const score = scaledScore(correct, total);
  const breakdown = domains
    .map((d) => {
      const ids = state.questionIds.filter((id) => questions.get(id)?.domainId === d.id);
      return { domainId: d.id, name: d.name, weight: d.weight, total: ids.length, correct: perQuestion.filter((p) => p.correct && ids.includes(p.id)).length };
    })
    .filter((d) => d.total > 0);
  return { correct, total, score, passed: score >= passingScore, breakdown, perQuestion };
}

/** Clamp untrusted client state to the attempt's question set. */
export function sanitizeMockState(input: Partial<MockState>, base: MockState, validOptions: ReadonlyMap<string, Set<string>>): MockState {
  const ids = base.questionIds;
  const answers: Record<string, string[]> = {};
  for (const id of ids) {
    const sel = input.answers?.[id];
    const opts = validOptions.get(id);
    if (Array.isArray(sel) && opts) {
      const clean = [...new Set(sel.filter((s) => typeof s === "string" && opts.has(s)))];
      if (clean.length) answers[id] = clean;
    }
  }
  const timeMs: Record<string, number> = {};
  for (const id of ids) {
    const t = Number(input.timeMs?.[id] ?? base.timeMs[id] ?? 0);
    timeMs[id] = Number.isFinite(t) ? Math.max(0, Math.min(t, 4 * 3_600_000)) : 0;
  }
  const flags = Array.isArray(input.flags) ? input.flags.filter((f) => ids.includes(f)) : base.flags;
  const ci = Number(input.currentIndex);
  return {
    questionIds: ids,
    answers,
    flags: [...new Set(flags)],
    timeMs,
    currentIndex: Number.isInteger(ci) ? Math.max(0, Math.min(ids.length - 1, ci)) : base.currentIndex,
  };
}

/** Below this share of questions answered, finishing a mock earns no completion XP. */
export const MOCK_MIN_ANSWERED_SHARE = 0.25;

/**
 * XP for finishing a mock, scaled by how much of it was actually attempted so that
 * submitting a near-empty exam can't be farmed. The pass bonus is added on top.
 */
export function mockXp(answered: number, total: number, passed: boolean, completeXp: number, passXp: number): number {
  if (total <= 0) return 0;
  const share = Math.min(1, Math.max(0, answered) / total);
  const completion = share < MOCK_MIN_ANSWERED_SHARE ? 0 : Math.round(completeXp * share);
  return completion + (passed ? passXp : 0);
}
