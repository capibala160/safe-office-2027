export type ReviewFinding = {
  start: number; quote: string; issue: string; role: string; risk: string;
  line?: number; basis?: string; replacement?: string; rule?: string; kind?: string; label?: string;
  missing?: boolean; stance?: string; key?: string; learned?: unknown;
  citations?: Array<Record<string, unknown>>;
};
export type ReviewOptions = { advanced?: boolean; title?: string; docType?: string; stance?: string; clauses?: boolean; cross?: boolean; dependency?: boolean; docId?: string; mode?: string };
export function review(body: string, roles: string[], references?: Array<{ body: string; title: string; id?: string; doc?: string; documentHash?: string }>, options?: ReviewOptions): Promise<ReviewFinding[]>;
export function parseOpinion(raw: string, text: string, role: string, offset: number, full: string): ReviewFinding[];
export function reviewPrompt(role: string, text: string, options?: { stance?: string; docType?: string; mode?: string }): string;
type Opinion = { start: number; quote: string; kind?: string; question: string };
export function sameIssue(a: Opinion, b: Opinion): boolean;
export function compareSources(text: string, docs: Array<{ body: string; title: string; id?: string }>, roles: string[]): ReviewFinding[];
export function consult(text: string, roles: string[], sources: string[], sourceHashes: Record<string, string>, current: () => boolean, progress: (done: number, total: number) => void, dual: boolean, options?: { stance?: string; docType?: string; mode?: string }): Promise<{ findings: ReviewFinding[]; failed: number; total: number }>;
export function inspect(body: string, role: string, references: Array<{ body: string; title: string }>): ReviewFinding[];
