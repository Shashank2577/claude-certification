// Types mirroring CONTENT_SCHEMA.md. Safe to import from client components.

export type CertId = string;

export interface TaskStatement {
  id: string;
  text: string;
  /** Optional skill weight inside the domain (any unit; only ratios matter). Mocks sample in proportion when every task has one. */
  weight?: number;
}

export interface Domain {
  id: string;
  name: string;
  weight: number;
  summary: string;
  color: string;
  taskStatements: TaskStatement[];
}

export interface ExamInfo {
  /** Items on the real exam, scored and unscored. Mocks use this many and score all of them. */
  questionCount: number;
  /** Items the real exam actually scores (e.g. 60 of 70). Display only. */
  scoredCount?: number;
  durationMinutes: number;
  passingScore: number;
  scoreScale: string;
  format?: string;
  delivery?: string;
  cost?: string;
  prerequisites?: string;
  retakePolicy?: string;
  sourceUrl?: string;
  verified?: boolean;
  notes?: string;
}

export interface Scenario {
  id: string;
  title: string;
  description: string;
}

export interface Cert {
  id: CertId;
  name: string;
  tagline: string;
  description: string;
  examInfo: ExamInfo;
  domains: Domain[];
  scenarios?: Scenario[];
}

export type ResourceType = "docs" | "video" | "blog" | "repo" | "course" | "community";

export interface LessonResource {
  title: string;
  url: string;
  type: ResourceType;
}

export interface Lesson {
  id: string;
  title: string;
  estMinutes: number;
  level: "core" | "deep";
  taskStatementIds: string[];
  eli5: string;
  body: string;
  visualId?: string;
  keyTakeaways: string[];
  examTips: string[];
  commonTraps: string[];
  resources: LessonResource[];
}

/** Lesson with its location attached by the loader. */
export interface LessonRef extends Lesson {
  certId: CertId;
  domainId: string;
}

export interface QuestionOption {
  id: string;
  text: string;
}

export interface Question {
  id: string;
  taskStatementId: string;
  scenario?: string;
  stem: string;
  options: QuestionOption[];
  correct: string[];
  explanation: string;
  whyWrong: Record<string, string>;
  difficulty: 1 | 2 | 3;
  /** Id from the visual registry. Rendered under the explanation, after answering. */
  visualId?: string;
  mindset: string;
  tags: string[];
  sourceRefs: string[];
}

export interface QuestionRef extends Question {
  certId: CertId;
  domainId: string;
}

/** Grading feedback plus the fields only revealed once the answer is locked in. */
export interface QuestionReveal {
  explanation: string;
  whyWrong: Record<string, string>;
  mindset?: string;
  visualId?: string;
}

/** What the client sees before answering: no answers or explanations. */
export interface PublicQuestion {
  id: string;
  certId: CertId;
  domainId: string;
  taskStatementId: string;
  scenario?: string;
  stem: string;
  options: QuestionOption[];
  choose: number;
  difficulty: 1 | 2 | 3;
}

export interface Flashcard {
  id: string;
  front: string;
  back: string;
  tags: string[];
}

export interface FlashcardRef extends Flashcard {
  certId: CertId;
  domainId: string;
}

export interface Resource {
  id: string;
  title: string;
  url: string;
  type: ResourceType;
  certIds: CertId[];
  domainIds: string[];
  description: string;
  priority: "must" | "should" | "nice";
  verified: boolean;
  estMinutes: number;
}

/** Insight items may be scoped to some certs; no `certIds` (or an empty list) means every cert. */
export interface CertScoped {
  certIds?: CertId[];
}

export interface MindsetPrinciple extends CertScoped {
  id: string;
  title: string;
  body: string;
  example: string;
}

/** A plain string (shown for every cert) or `{ text, certIds }` in insights.json. */
export type ScopedText = string | ({ text: string } & CertScoped);

/** insights.json as stored. */
export interface InsightsFile {
  candidateReports: { source: string; url: string; cert: string; summary: string; tips: string[] }[];
  mindsetPrinciples: MindsetPrinciple[];
  examDayChecklist: ScopedText[];
  commonMistakes: ScopedText[];
}

/** Insights already filtered for one cert, ready to render. */
export interface Insights {
  candidateReports: InsightsFile["candidateReports"];
  mindsetPrinciples: MindsetPrinciple[];
  examDayChecklist: string[];
  commonMistakes: string[];
}

function appliesTo(item: CertScoped, certId: CertId | null | undefined): boolean {
  const ids = Array.isArray(item.certIds) ? item.certIds : [];
  return ids.length === 0 || (!!certId && ids.includes(certId));
}

function scopedText(item: unknown): ({ text: string } & CertScoped) | null {
  if (typeof item === "string") return item.trim() ? { text: item } : null;
  if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string" && (item as { text: string }).text.trim()) {
    return item as { text: string } & CertScoped;
  }
  return null;
}

/**
 * Keep global items plus those scoped to `certId`. Malformed entries are dropped.
 * With no active cert, only global items show.
 */
export function filterInsights(file: Partial<InsightsFile>, certId: CertId | null | undefined): Insights {
  const texts = (list: unknown) =>
    (Array.isArray(list) ? list : [])
      .map(scopedText)
      .filter((t): t is { text: string } & CertScoped => !!t && appliesTo(t, certId))
      .map((t) => t.text);
  return {
    candidateReports: Array.isArray(file.candidateReports) ? file.candidateReports : [],
    mindsetPrinciples: (Array.isArray(file.mindsetPrinciples) ? file.mindsetPrinciples : []).filter(
      (p) => !!p && typeof p === "object" && typeof p.id === "string" && appliesTo(p, certId),
    ),
    examDayChecklist: texts(file.examDayChecklist),
    commonMistakes: texts(file.commonMistakes),
  };
}

export type PlanBlockKind = "lesson" | "quiz" | "flashcards" | "mock" | "review" | "resource";

export interface PlanBlock {
  kind: PlanBlockKind;
  refId: string | null;
  title: string;
  minutes: number;
}

export interface PlanDay {
  day: number;
  title: string;
  blocks: PlanBlock[];
}

export interface StudyPlan {
  id: string;
  title: string;
  certId: CertId;
  description: string;
  days: PlanDay[];
}

export function toPublicQuestion(q: QuestionRef): PublicQuestion {
  return {
    id: q.id,
    certId: q.certId,
    domainId: q.domainId,
    taskStatementId: q.taskStatementId,
    scenario: q.scenario,
    stem: q.stem,
    options: q.options,
    choose: q.correct.length,
    difficulty: q.difficulty,
  };
}
