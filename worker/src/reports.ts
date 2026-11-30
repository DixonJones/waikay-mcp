// Helpers for topic reports (the content gap / action plan JSON files linked from the overview).
// Pure functions with no imports, so they can be tested on their own.

export interface TopicReport {
  topic: string;
  updated?: string;
  url: string;
}

/** Largest report text we hand back to an assistant, in characters. */
export const MAX_REPORT_CHARS = 150_000;

/** Pull the topic report list out of an /api/track?source=overview response. */
export function parseReports(body: unknown): TopicReport[] {
  const data = (body as { data?: { topic_reports?: unknown } } | null)?.data;
  const list = Array.isArray(data?.topic_reports) ? (data!.topic_reports as unknown[]) : [];
  const out: TopicReport[] = [];
  for (const item of list) {
    const r = item as { topic?: unknown; updated?: unknown; url?: unknown };
    if (typeof r?.topic === "string" && typeof r?.url === "string") {
      out.push({ topic: r.topic, updated: typeof r.updated === "string" ? r.updated : undefined, url: r.url });
    }
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Match a topic by exact name first, then by a unique partial match. */
export function findReport(
  reports: TopicReport[],
  query: string,
): { report?: TopicReport; matches: TopicReport[] } {
  const q = norm(query);
  const exact = reports.filter((r) => norm(r.topic) === q);
  if (exact.length === 1) return { report: exact[0], matches: exact };
  const partial = exact.length ? exact : reports.filter((r) => q && norm(r.topic).includes(q));
  return partial.length === 1 ? { report: partial[0], matches: partial } : { matches: partial };
}

/** Only ever fetch the report files Waikay publishes, never an arbitrary address. */
export function isAllowedReportUrl(u: string): boolean {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && x.hostname === "jscloud.net" && /^\/wk\/[A-Za-z0-9_-]+\.json$/.test(x.pathname);
  } catch {
    return false;
  }
}

const key = (s: string) => s.toLowerCase().replace(/[\s-]+/g, "_");

/** Return one top-level section of a report, or the list of sections that exist. */
export function pickSection(doc: unknown, section: string): { value?: unknown; available: string[] } {
  const root = doc as Record<string, unknown> | null;
  const inner = (root && typeof root === "object" && root.content_gap_analysis && typeof root.content_gap_analysis === "object"
    ? root.content_gap_analysis
    : root) as Record<string, unknown> | null;
  const available = inner && typeof inner === "object" ? Object.keys(inner) : [];
  const hit = available.find((k) => key(k) === key(section));
  return hit === undefined ? { available } : { value: inner![hit], available };
}

export function capText(text: string, max = MAX_REPORT_CHARS): { text: string; truncated: boolean } {
  return text.length <= max ? { text, truncated: false } : { text: text.slice(0, max), truncated: true };
}
