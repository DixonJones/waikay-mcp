#!/usr/bin/env python3
"""Waikay Brand Visibility MCP Server"""
import json
import os
import re
from urllib.parse import urlparse

import httpx
from mcp.server.fastmcp import FastMCP

BASE_URL = "https://app.waikay.io"

mcp = FastMCP("waikay")


def _key() -> str:
    key = os.environ.get("WAIKAY_API_KEY", "")
    if not key:
        raise ValueError("WAIKAY_API_KEY environment variable is not set")
    return key


async def _request(method: str, path: str, params: dict, body: dict | None = None) -> dict:
    key = _key()
    params["key"] = key
    # Use header-based auth for write operations (recommended by Waikay for POST/PATCH/DELETE)
    headers = {"X-API-Key": key} if method != "GET" else {}
    async with httpx.AsyncClient() as client:
        resp = await client.request(
            method, f"{BASE_URL}{path}", params=params, json=body, headers=headers, timeout=30
        )
        resp.raise_for_status()
        return resp.json()


# ---------------------------------------------------------------------------
# Projects
# ---------------------------------------------------------------------------

@mcp.tool()
async def list_projects() -> dict:
    """List all Waikay tracked projects, returning project IDs and URLs."""
    return await _request("GET", "/api/projects", {})


# ---------------------------------------------------------------------------
# Tracking / analytics
# ---------------------------------------------------------------------------

@mcp.tool()
async def get_overview(project_id: int, prompt_id: int | None = None) -> dict:
    """
    Get brand mention counts by AI model (ChatGPT, Claude, Gemini, Sonar) over a 7-day window.
    Omit prompt_id for project-level aggregation, or supply it for a specific prompt.
    """
    params: dict = {"project": project_id, "source": "overview"}
    if prompt_id is not None:
        params["prompt"] = prompt_id
    return await _request("GET", "/api/track", params)


@mcp.tool()
async def get_rankings(project_id: int, prompt_id: int | None = None) -> dict:
    """
    Get share-of-voice and competitive positioning over a 30-day rolling window.
    Omit prompt_id for project-level aggregation, or supply it for a specific prompt.
    """
    params: dict = {"project": project_id, "source": "rankings"}
    if prompt_id is not None:
        params["prompt"] = prompt_id
    return await _request("GET", "/api/track", params)


@mcp.tool()
async def get_sources(project_id: int, prompt_id: int | None = None) -> dict:
    """
    Get citation and URL analysis across AI models over a 30-day rolling window.
    Omit prompt_id for project-level aggregation, or supply it for a specific prompt.
    """
    params: dict = {"project": project_id, "source": "sources"}
    if prompt_id is not None:
        params["prompt"] = prompt_id
    return await _request("GET", "/api/track", params)


@mcp.tool()
async def get_scores(project_id: int) -> dict:
    """
    Get AI knowledge scores by model and date over a 365-day window (project level only).
    """
    return await _request("GET", "/api/track", {"project": project_id, "source": "scores"})


# ---------------------------------------------------------------------------
# Prompt management
# ---------------------------------------------------------------------------

@mcp.tool()
async def list_prompts(
    project_id: int,
    include_inactive: bool = True,
    include_deleted: bool = False,
) -> dict:
    """
    List all tracked prompts for a project, including their models, frequency, and active status.
    include_inactive defaults to True (matches API default). Set include_deleted to see deleted prompts.
    """
    params: dict = {
        "project": project_id,
        "include_inactive": 1 if include_inactive else 0,
        "include_deleted": 1 if include_deleted else 0,
    }
    return await _request("GET", "/api/prompts", params)


@mcp.tool()
async def create_prompt(
    project_id: int,
    prompt_string: str,
    models: list[int],
    frequency: int,
    audience: int = 0,
) -> dict:
    """
    Create a new tracked prompt for a project.
    - models: list of model IDs to track. Options:
        1=Sonar, 3=ChatGPT, 5=Claude, 100=Gemini,
        101=AI Mode (scraped), 102=ChatGPT (scraped), 103=Gemini (scraped), 104=Copilot (scraped)
    - frequency: 1=daily, 2=every 2 days, 7=weekly
    - audience: audience identifier integer (default 0)
    - prompt_string: max 500 characters; cannot be changed after creation
    Returns the new prompt_id, or 402 if the account has insufficient credits.
    """
    body: dict = {
        "prompt_string": prompt_string,
        "models": models,
        "frequency": frequency,
        "audience": audience,
    }
    return await _request("POST", "/api/prompts", {"project": project_id}, body)


@mcp.tool()
async def update_prompt(
    project_id: int,
    prompt_id: int,
    models: list[int] | None = None,
    frequency: int | None = None,
    audience: int | None = None,
    active: int | None = None,
) -> dict:
    """
    Update an existing prompt. The prompt_string cannot be changed after creation.
    Only supply the fields you want to update.
    - frequency: 1=daily, 2=every 2 days, 7=weekly
    - active: 1=running, 0=paused, 2=deleted
    """
    body: dict = {}
    if models is not None:
        body["models"] = models
    if frequency is not None:
        body["frequency"] = frequency
    if audience is not None:
        body["audience"] = audience
    if active is not None:
        body["active"] = active
    return await _request("PATCH", "/api/prompts", {"project": project_id, "prompt": prompt_id}, body)


@mcp.tool()
async def delete_prompt(project_id: int, prompt_id: int) -> dict:
    """
    Soft-delete a tracked prompt. This operation is idempotent.
    """
    return await _request("DELETE", "/api/prompts", {"project": project_id, "prompt": prompt_id})


# ---------------------------------------------------------------------------
# Topic reports (content gap analyses with action plans)
# ---------------------------------------------------------------------------

MAX_REPORT_CHARS = 150_000
_REPORT_PATH = re.compile(r"^/wk/[A-Za-z0-9_-]+\.json$")


def _parse_reports(body: dict) -> list[dict]:
    data = body.get("data") if isinstance(body, dict) else None
    items = data.get("topic_reports") if isinstance(data, dict) else None
    out = []
    for item in items if isinstance(items, list) else []:
        if isinstance(item, dict) and isinstance(item.get("topic"), str) and isinstance(item.get("url"), str):
            out.append({"topic": item["topic"], "updated": item.get("updated"), "url": item["url"]})
    return out


def _norm(s: str) -> str:
    return " ".join(s.lower().split())


def _find_report(reports: list[dict], query: str) -> tuple[dict | None, list[dict]]:
    """Match a topic by exact name first, then by a unique partial match."""
    q = _norm(query)
    exact = [r for r in reports if _norm(r["topic"]) == q]
    if len(exact) == 1:
        return exact[0], exact
    partial = exact or [r for r in reports if q and q in _norm(r["topic"])]
    return (partial[0] if len(partial) == 1 else None), partial


def _is_allowed_report_url(url: str) -> bool:
    """Only ever fetch the report files Waikay publishes, never an arbitrary address."""
    try:
        u = urlparse(url)
    except ValueError:
        return False
    return u.scheme == "https" and u.hostname == "jscloud.net" and bool(_REPORT_PATH.match(u.path))


def _section_key(s: str) -> str:
    return re.sub(r"[\s-]+", "_", s.lower())


def _pick_section(doc, section: str) -> tuple[object | None, list[str]]:
    inner = doc.get("content_gap_analysis") if isinstance(doc, dict) else None
    inner = inner if isinstance(inner, dict) else doc
    available = list(inner.keys()) if isinstance(inner, dict) else []
    for k in available:
        if _section_key(k) == _section_key(section):
            return inner[k], available
    return None, available


async def _load_reports(project_id: int) -> list[dict]:
    body = await _request("GET", "/api/track", {"project": project_id, "source": "overview"})
    return _parse_reports(body)


@mcp.tool()
async def list_topic_reports(project_id: int) -> dict:
    """
    List the action plans for a project. Each action plan is built from a topic report (a content
    gap analysis), so the two terms mean the same thing here. Returns one entry per topic with the
    date it was last updated. Use this first when the user asks about action plans, GEO action
    plans, topic reports or content gap analyses, to find the exact topic name, then call
    get_topic_report. It is much smaller than get_overview.
    """
    reports = await _load_reports(project_id)
    return {
        "project_id": project_id,
        "count": len(reports),
        "topics": [{"topic": r["topic"], "updated": r["updated"]} for r in reports],
    }


@mcp.tool()
async def get_topic_report(project_id: int, topic: str, section: str | None = None) -> dict:
    """
    Get the GEO action plan for a topic, which is built from its topic report (content gap
    analysis). Use this when the user asks for an action plan, a topic report, a content gap
    analysis, or what to fix or write for a topic. Returns the competitive landscape, content gaps,
    topic coverage gaps, recommendations (new content, enhancements, structural improvements),
    implementation priorities by timeframe, AI scores and backlinks. Use list_topic_reports to
    find topic names.
    - topic: topic name; case does not matter and a unique partial name also works
    - section: optional, return only this part (for example recommendations, content_gaps,
      topic_coverage_gaps, implementation_priority, backlinks)
    """
    reports = await _load_reports(project_id)
    report, matches = _find_report(reports, topic)
    if report is None:
        if len(matches) > 1:
            raise ValueError(
                f'More than one topic matches "{topic}": {"; ".join(r["topic"] for r in matches)}. Use the exact name.'
            )
        names = "; ".join(r["topic"] for r in reports) or "none"
        raise ValueError(f'No topic report matches "{topic}". Available topics: {names}.')
    if not _is_allowed_report_url(report["url"]):
        raise ValueError("The report link for this topic is not a Waikay report address, so it was not fetched.")

    async with httpx.AsyncClient() as client:
        resp = await client.get(report["url"], timeout=30)
    if resp.status_code != 200:
        raise ValueError(f'The report file for "{report["topic"]}" could not be fetched (HTTP {resp.status_code}).')
    try:
        doc = resp.json()
    except ValueError:
        raise ValueError(f'The report file for "{report["topic"]}" is not valid JSON.')

    if section:
        value, available = _pick_section(doc, section)
        if value is None:
            raise ValueError(f'This report has no section "{section}". Sections: {", ".join(available)}.')
        result = {"topic": report["topic"], "updated": report["updated"], "section": section, "content": value}
    else:
        result = {"topic": report["topic"], "updated": report["updated"], "report": doc}

    text = json.dumps(result, separators=(",", ":"))
    if len(text) > MAX_REPORT_CHARS:
        return {
            "topic": report["topic"],
            "truncated": True,
            "note": "This report was too large and has been cut off. Call again with a section to get a specific part.",
            "text": text[:MAX_REPORT_CHARS],
        }
    return result


def main():
    mcp.run()
