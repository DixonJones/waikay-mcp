import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { fetchReportText, waikay } from "./waikay";
import { capText, findReport, isAllowedReportUrl, parseReports, pickSection } from "./reports";

const MODELS =
  "1=Sonar, 3=ChatGPT, 5=Claude, 100=Gemini, 101=AI Mode (scraped), 102=ChatGPT (scraped), 103=Gemini (scraped), 104=Copilot (scraped)";

type Method = "GET" | "POST" | "PATCH" | "DELETE";
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function buildServer(apiKey: string): McpServer {
  const server = new McpServer({ name: "waikay", version: "0.1.0" });

  const run = async (
    method: Method,
    path: string,
    params: Record<string, string | number>,
    body?: unknown,
  ): Promise<ToolResult> => {
    try {
      const r = await waikay(apiKey, method, path, params, body);
      const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body, null, 2);
      return r.ok
        ? { content: [{ type: "text", text }] }
        : { isError: true, content: [{ type: "text", text: `Waikay API returned ${r.status}: ${text}` }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: `Request to Waikay failed: ${String(e)}` }] };
    }
  };

  // Every tool declares all three hints explicitly, as OpenAI's guidelines require.
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
  const project_id = z.number().int().describe("Waikay project ID (from list_projects)");
  const prompt_id = z.number().int().optional().describe("Omit for project-level aggregation, or supply a prompt ID");

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description: "List all Waikay tracked projects, returning project IDs and URLs.",
      inputSchema: {},
      annotations: readOnly,
    },
    () => run("GET", "/api/projects", {}),
  );

  const tracking = (name: string, title: string, source: string, description: string) =>
    server.registerTool(
      name,
      { title, description, inputSchema: { project_id, prompt_id }, annotations: readOnly },
      ({ project_id, prompt_id }) =>
        run("GET", "/api/track", {
          project: project_id,
          source,
          ...(prompt_id !== undefined ? { prompt: prompt_id } : {}),
        }),
    );

  tracking(
    "get_overview",
    "Brand mention overview",
    "overview",
    "Get brand mention counts by AI model (ChatGPT, Claude, Gemini, Sonar) over a 7-day window. Omit prompt_id for project-level aggregation, or supply it for a specific prompt.",
  );
  tracking(
    "get_rankings",
    "Share of voice rankings",
    "rankings",
    "Get share-of-voice and competitive positioning over a 30-day rolling window. Omit prompt_id for project-level aggregation, or supply it for a specific prompt.",
  );
  tracking(
    "get_sources",
    "Citation sources",
    "sources",
    "Get citation and URL analysis across AI models over a 30-day rolling window. Omit prompt_id for project-level aggregation, or supply it for a specific prompt.",
  );

  server.registerTool(
    "get_scores",
    {
      title: "AI knowledge scores",
      description: "Get AI knowledge scores by model and date over a 365-day window (project level only).",
      inputSchema: { project_id },
      annotations: readOnly,
    },
    ({ project_id }) => run("GET", "/api/track", { project: project_id, source: "scores" }),
  );

  const fail = (message: string): ToolResult => ({ isError: true, content: [{ type: "text", text: message }] });
  const ok = (value: unknown): ToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

  /** Look up a project's topic reports through the user's own key. */
  const loadReports = async (projectId: number) => {
    const r = await waikay(apiKey, "GET", "/api/track", { project: projectId, source: "overview" });
    if (!r.ok) {
      const detail = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
      return { error: fail(`Waikay API returned ${r.status}: ${detail}`) };
    }
    return { reports: parseReports(r.body) };
  };

  server.registerTool(
    "list_topic_reports",
    {
      title: "List action plans (topic reports)",
      description:
        "List the action plans for a project. Each action plan is built from a topic report (a content gap analysis), so the two terms mean the same thing here. Returns one entry per topic with the date it was last updated. Use this first when the user asks about action plans, GEO action plans, topic reports or content gap analyses, to find the exact topic name, then call get_topic_report. It is much smaller than get_overview.",
      inputSchema: { project_id },
      annotations: readOnly,
    },
    async ({ project_id }) => {
      try {
        const { reports, error } = await loadReports(project_id);
        if (error) return error;
        return ok({
          project_id,
          count: reports!.length,
          topics: reports!.map((r) => ({ topic: r.topic, updated: r.updated })),
        });
      } catch (e) {
        return fail(`Request to Waikay failed: ${String(e)}`);
      }
    },
  );

  server.registerTool(
    "get_topic_report",
    {
      title: "Get action plan (topic report)",
      description:
        "Get the GEO action plan for a topic, which is built from its topic report (content gap analysis). Use this when the user asks for an action plan, a topic report, a content gap analysis, or what to fix or write for a topic. Returns the competitive landscape, content gaps, topic coverage gaps, recommendations (new content, enhancements, structural improvements), implementation priorities by timeframe, AI scores and backlinks. Use list_topic_reports to find topic names. Optionally pass a section (for example recommendations, content_gaps, topic_coverage_gaps, implementation_priority, backlinks) to get just that part.",
      inputSchema: {
        project_id,
        topic: z.string().min(1).describe("Topic name from list_topic_reports. Case does not matter; a unique partial name also works."),
        section: z
          .string()
          .optional()
          .describe("Optional: return only this section of the report, such as recommendations or content_gaps."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ project_id, topic, section }) => {
      try {
        const { reports, error } = await loadReports(project_id);
        if (error) return error;
        const { report, matches } = findReport(reports!, topic);
        const names = (list: { topic: string }[]) => list.map((r) => r.topic).join("; ");
        if (!report) {
          return fail(
            matches.length > 1
              ? `More than one topic matches "${topic}": ${names(matches)}. Use the exact name.`
              : `No topic report matches "${topic}". Available topics: ${names(reports!) || "none"}.`,
          );
        }
        if (!isAllowedReportUrl(report.url)) return fail("The report link for this topic is not a Waikay report address, so it was not fetched.");

        const file = await fetchReportText(report.url);
        if (!file.ok) return fail(`The report file for "${report.topic}" could not be fetched (HTTP ${file.status}). Try again shortly.`);

        let payload: unknown;
        try {
          payload = JSON.parse(file.text);
        } catch {
          return fail(`The report file for "${report.topic}" is not valid JSON.`);
        }

        if (section) {
          const { value, available } = pickSection(payload, section);
          if (value === undefined) return fail(`This report has no section "${section}". Sections: ${available.join(", ")}.`);
          payload = { topic: report.topic, updated: report.updated, section, content: value };
        } else {
          payload = { topic: report.topic, updated: report.updated, report: payload };
        }

        const { text, truncated } = capText(JSON.stringify(payload));
        return {
          content: [
            { type: "text", text },
            ...(truncated
              ? [{ type: "text" as const, text: "Note: this report was too large and has been cut off. Call again with a section to get a specific part." }]
              : []),
          ],
        };
      } catch (e) {
        return fail(`Request to Waikay failed: ${String(e)}`);
      }
    },
  );

  server.registerTool(
    "list_prompts",
    {
      title: "List prompts",
      description:
        "List all tracked prompts for a project, including their models, frequency, and active status. include_inactive defaults to true. Set include_deleted to see deleted prompts.",
      inputSchema: {
        project_id,
        include_inactive: z.boolean().default(true),
        include_deleted: z.boolean().default(false),
      },
      annotations: readOnly,
    },
    ({ project_id, include_inactive, include_deleted }) =>
      run("GET", "/api/prompts", {
        project: project_id,
        include_inactive: include_inactive ? 1 : 0,
        include_deleted: include_deleted ? 1 : 0,
      }),
  );

  server.registerTool(
    "create_prompt",
    {
      title: "Create prompt",
      description: `Create a new tracked prompt for a project. This uses account credits and returns 402 if credits are insufficient. models: list of model IDs (${MODELS}). frequency: 1=daily, 2=every 2 days, 7=weekly. prompt_string: max 500 characters and cannot be changed after creation. Returns the new prompt_id.`,
      inputSchema: {
        project_id,
        prompt_string: z.string().min(1).max(500),
        models: z.array(z.number().int()).min(1).describe(`Model IDs: ${MODELS}`),
        frequency: z.number().int().describe("1=daily, 2=every 2 days, 7=weekly"),
        audience: z.number().int().default(0).describe("Audience identifier integer (default 0)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ project_id, prompt_string, models, frequency, audience }) =>
      run("POST", "/api/prompts", { project: project_id }, { prompt_string, models, frequency, audience }),
  );

  server.registerTool(
    "update_prompt",
    {
      title: "Update prompt",
      description:
        "Update an existing prompt. The prompt_string cannot be changed after creation. Only supply the fields you want to update. frequency: 1=daily, 2=every 2 days, 7=weekly. active: 1=running, 0=paused, 2=deleted.",
      inputSchema: {
        project_id,
        prompt_id: z.number().int(),
        models: z.array(z.number().int()).optional().describe(`Model IDs: ${MODELS}`),
        frequency: z.number().int().optional(),
        audience: z.number().int().optional(),
        active: z.number().int().optional().describe("1=running, 0=paused, 2=deleted"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ project_id, prompt_id, models, frequency, audience, active }) => {
      const body: Record<string, unknown> = {};
      if (models !== undefined) body.models = models;
      if (frequency !== undefined) body.frequency = frequency;
      if (audience !== undefined) body.audience = audience;
      if (active !== undefined) body.active = active;
      return run("PATCH", "/api/prompts", { project: project_id, prompt: prompt_id }, body);
    },
  );

  server.registerTool(
    "delete_prompt",
    {
      title: "Delete prompt",
      description: "Soft-delete a tracked prompt. This operation is idempotent.",
      inputSchema: { project_id, prompt_id: z.number().int() },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    ({ project_id, prompt_id }) => run("DELETE", "/api/prompts", { project: project_id, prompt: prompt_id }),
  );

  return server;
}

/** Stateless streamable-HTTP MCP endpoint: a fresh server per request, scoped to the caller's API key. */
export async function handleMcp(request: Request, apiKey: string): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await buildServer(apiKey).connect(transport);
  return transport.handleRequest(request);
}
