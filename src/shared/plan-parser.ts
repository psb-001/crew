import type { ParsedPlan, PlanStep } from './contracts';

const SESSION_NAME_MAX_PREFIX = 47;
const SESSION_NAME_MAX_TOTAL = 50;
const BRANCH_SLUG_MAX_LENGTH = 40;

const LEADING_ACTION_VERB_RE =
  /^(?:please\s+)?(?:set\s+up|wire\s+up|hook\s+up|clean\s+up|add|build|change|configure|create|define|delete|design|document|edit|enable|ensure|expose|extract|fix|implement|improve|integrate|introduce|make|migrate|modify|move|optimize|prepare|refactor|remove|rename|replace|review|run|scaffold|setup|simplify|split|support|test|update|upgrade|validate|verify|write)\b[\s:,-]*(?:(?:the|a|an)\s+)?/i;

const EXPLICIT_PLAN_HEADING_RE =
  /^(?:#{1,6}\s+)?(?:\*\*|__)?(?:implementation\s+|action\s+|work\s+|execution\s+|proposed\s+|step-by-step\s+)?plan(?:\*\*|__)?(?:\s*[:\-–—]\s*(.*))?$/i;

const MARKDOWN_HEADING_RE = /^#{1,6}\s+(.+)$/;
const NUMBERED_HEADING_RE =
  /^#{1,6}\s+(?:(?:step|phase|stage)\s+)?(\d+)\s*(?:[.):\-–—]\s*|\s+)(.+)$/i;
const NUMBERED_LIST_RE = /^([ \t]*)(\d+)[.)]\s+(.+)$/;

function stripMarkdownFormatting(raw: string): string {
  let out = raw.trim();
  // Remove leading task checkbox markers like `[ ] ` or `[x] `.
  out = out.replace(/^\[[ xX]\]\s+/, '');
  // Replace Markdown links `[label](url)` with `label`.
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  // Unwrap inline code backticks.
  out = out.replace(/`+([^`]*)`+/g, '$1');
  // Unwrap bold / italic / strikethrough markers without breaking snake_case identifiers.
  out = out.replace(/(\*\*|~~)(.+?)\1/g, '$2');
  out = out.replace(/(^|[^\w])__(.+?)__(?=[^\w]|$)/g, '$1$2');
  out = out.replace(/\*([^*\n]+?)\*/g, '$1');
  out = out.replace(/(^|[^\w])_([^_\n]+?)_(?=[^\w]|$)/g, '$1$2');
  // Strip remaining stray markdown heading/quote markers and collapse whitespace.
  out = out.replace(/^[#>*\s]+/, '');
  out = out.replace(/\s+/g, ' ').trim();
  // Remove trailing colon or semicolon used as label punctuation.
  out = out.replace(/[:;]+$/, '').trim();
  return out;
}

function indentWidth(whitespace: string): number {
  let width = 0;
  for (let i = 0; i < whitespace.length; i++) {
    width += whitespace[i] === '\t' ? 2 : 1;
  }
  return width;
}

function capitalizeFirst(text: string): string {
  if (!text) return text;
  return text[0].toUpperCase() + text.slice(1);
}

function buildSuggestedSessionName(rawTitle: string): string {
  const cleaned = stripMarkdownFormatting(rawTitle).replace(/\.+$/, '').trim();
  const withoutVerb = cleaned.replace(LEADING_ACTION_VERB_RE, '').trim();
  const base = capitalizeFirst(withoutVerb.length > 0 ? withoutVerb : cleaned);

  if (base.length <= SESSION_NAME_MAX_TOTAL) {
    return base;
  }
  return `${base.slice(0, SESSION_NAME_MAX_PREFIX).trimEnd()}...`;
}

function buildSuggestedBranchName(label: string): string {
  const slug = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, BRANCH_SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');

  const safeSlug = slug.length > 0 ? slug : 'plan';
  return `feat/${safeSlug}`;
}

/**
 * Extracts a structured implementation plan from assistant text (SESSIONS.md §3):
 * - Skips fenced code blocks (``` and ~~~).
 * - Prefers numbered Markdown headings; otherwise selects least-indented numbered list items.
 * - Requires at least 2 steps, or an explicit Plan heading/label plus at least 1 step.
 * - Cleans Markdown formatting and leading action verbs, caps `suggestedSessionName`
 *   to 47 chars + `...`, and builds a clean git-safe `suggestedBranchName` (`feat/<slug>`).
 */
export function parsePlanFromText(text: string): ParsedPlan | null {
  if (!text || text.trim().length === 0) {
    return null;
  }

  const lines = text.split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  let hasExplicitPlanHeading = false;
  let heading: string | undefined;

  const numberedHeadings: Array<{ index: number; raw: string }> = [];
  const numberedListItems: Array<{ indent: number; index: number; raw: string }> = [];

  for (const line of lines) {
    // Track fenced code blocks and skip everything inside them.
    if (!inFence) {
      const openFence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openFence) {
        const marker = openFence[1];
        const rest = openFence[2];
        if (marker[0] === '~' || !rest.includes('`')) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
          continue;
        }
      }
    } else {
      const closeFence = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeFence && closeFence[1][0] === fenceChar && closeFence[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) continue;

    // Check numbered heading first (e.g. `### 1. Update welcome.md` or `## Step 1: Greeting`).
    const numberedHeadingMatch = NUMBERED_HEADING_RE.exec(trimmed);
    if (numberedHeadingMatch) {
      const stepNum = Number.parseInt(numberedHeadingMatch[1], 10);
      const rawContent = numberedHeadingMatch[2].trim();
      // Avoid treating a standalone year like `## 2026 Roadmap` as a numbered step.
      const hasDelimiterOrStepKeyword =
        /^#{1,6}\s+(?:step|phase|stage)\s+\d+/i.test(trimmed) ||
        /^#{1,6}\s+\d+\s*[.):\-–—]/.test(trimmed);
      if (hasDelimiterOrStepKeyword && rawContent.length > 0 && stepNum > 0 && stepNum <= 999) {
        numberedHeadings.push({ index: stepNum, raw: rawContent });
        continue;
      }
    }

    // Check explicit Plan heading or label (e.g. `## Plan`, `## Implementation Plan: Greeting`, `**Plan:**`).
    const explicitPlanMatch = EXPLICIT_PLAN_HEADING_RE.exec(trimmed);
    if (explicitPlanMatch) {
      hasExplicitPlanHeading = true;
      if (!heading) {
        const cleanedHeading = stripMarkdownFormatting(trimmed);
        if (cleanedHeading) {
          heading = cleanedHeading;
        }
      }
      continue;
    }

    // Check generic Markdown heading (also detects headings containing the word "plan").
    const genericHeadingMatch = MARKDOWN_HEADING_RE.exec(trimmed);
    if (genericHeadingMatch) {
      const cleanedHeading = stripMarkdownFormatting(genericHeadingMatch[1]);
      if (/\bplan\b/i.test(cleanedHeading)) {
        hasExplicitPlanHeading = true;
      }
      if (!heading && cleanedHeading) {
        heading = cleanedHeading;
      }
      continue;
    }

    // Check numbered list item (`1. ...` or `1) ...`).
    const listMatch = NUMBERED_LIST_RE.exec(line);
    if (listMatch) {
      const indent = indentWidth(listMatch[1]);
      const stepNum = Number.parseInt(listMatch[2], 10);
      const rawContent = listMatch[3].trim();
      if (rawContent.length > 0) {
        numberedListItems.push({ indent, index: stepNum, raw: rawContent });
      }
    }
  }

  // Prefer numbered headings when they qualify; otherwise fall back to least-indented list items.
  let chosenRawSteps: Array<{ index: number; raw: string }> = [];

  const minRequired = hasExplicitPlanHeading ? 1 : 2;
  if (numberedHeadings.length >= minRequired) {
    chosenRawSteps = numberedHeadings;
  } else if (numberedListItems.length > 0) {
    let minIndent = Number.POSITIVE_INFINITY;
    for (const item of numberedListItems) {
      if (item.indent < minIndent) {
        minIndent = item.indent;
      }
    }
    const topLevel = numberedListItems.filter((item) => item.indent === minIndent);
    if (topLevel.length >= minRequired) {
      chosenRawSteps = topLevel.map(({ index, raw }) => ({ index, raw }));
    }
  }

  if (chosenRawSteps.length < minRequired) {
    return null;
  }

  const steps: PlanStep[] = chosenRawSteps
    .map((step, i) => ({
      index: step.index > 0 ? step.index : i + 1,
      title: stripMarkdownFormatting(step.raw),
      raw: step.raw,
    }))
    .filter((step) => step.title.length > 0);

  if (steps.length < minRequired) {
    return null;
  }

  // First step suggests the session name and branch slug (SESSIONS.md §3).
  const suggestedSessionName = buildSuggestedSessionName(steps[0].raw);
  const suggestedBranchName = buildSuggestedBranchName(suggestedSessionName);

  const result: ParsedPlan = {
    suggestedSessionName,
    suggestedBranchName,
    steps,
  };
  if (heading) {
    result.heading = heading;
  }
  return result;
}
