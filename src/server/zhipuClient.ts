export interface ZhipuMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ZhipuChatOptions {
  messages: ZhipuMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  disableThinking?: boolean;
  timeoutMs?: number;
}

export interface ZhipuChatResult {
  content: string;
  reasoning: string;
  model: string;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

const DEFAULT_BASE_URL = "https://open.bigmodel.cn/api/paas/v4/chat/completions";
const DEFAULT_MODEL = "glm-5.3-flash";

export function getZhipuConfig(): { apiKey: string; model: string; baseUrl: string; configured: boolean } {
  const apiKey = (process.env.ZHIPU_API_KEY ?? "").trim();
  const model = (process.env.ZHIPU_MODEL ?? DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const baseUrl = (process.env.ZHIPU_API_URL ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL;
  return { apiKey, model, baseUrl, configured: apiKey.length > 0 };
}

export async function callZhipuChat(options: ZhipuChatOptions): Promise<ZhipuChatResult> {
  const cfg = getZhipuConfig();
  if (!cfg.configured) {
    throw new Error("ZHIPU_API_KEY is not configured in server environment.");
  }
  const model = options.model || cfg.model;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 90_000);

  try {
    const payload: Record<string, unknown> = {
      model,
      messages: options.messages,
      temperature: options.temperature ?? 0.35,
      max_tokens: options.maxTokens ?? 4096
    };
    if (options.disableThinking !== false) {
      payload.thinking = { type: "disabled" };
    }

    const res = await fetch(cfg.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`Zhipu API HTTP ${res.status}: ${rawText.slice(0, 300)}`);
    }

    const data = JSON.parse(rawText) as {
      model?: string;
      choices?: Array<{ message?: { content?: string; reasoning_content?: string } }>;
      usage?: ZhipuChatResult["usage"];
    };
    const msg = data.choices?.[0]?.message;
    const content = (msg?.content ?? "").trim();
    const reasoning = (msg?.reasoning_content ?? "").trim();
    return {
      content,
      reasoning,
      model: data.model || model,
      usage: data.usage
    };
  } finally {
    clearTimeout(timeout);
  }
}

/** Robustly extract JSON object or array from an LLM response (handling markdown fences & prose). */
export function parseZhipuJson<T>(raw: string): T {
  const cleaned = raw.trim();
  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
  const candidate = fenceMatch ? fenceMatch[1]!.trim() : cleaned;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    // Fallback: slice outermost { ... } or [ ... ]
    const objStart = candidate.indexOf("{");
    const objEnd = candidate.lastIndexOf("}");
    const arrStart = candidate.indexOf("[");
    const arrEnd = candidate.lastIndexOf("]");
    if (objStart !== -1 && objEnd > objStart && (arrStart === -1 || objStart < arrStart)) {
      return JSON.parse(candidate.slice(objStart, objEnd + 1)) as T;
    }
    if (arrStart !== -1 && arrEnd > arrStart) {
      return JSON.parse(candidate.slice(arrStart, arrEnd + 1)) as T;
    }
    throw new Error(`Failed to parse JSON from glm-5.3-flash output: ${candidate.slice(0, 220)}`);
  }
}

/** Strip HTML entities cleanly. */
function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ArxivMetadata {
  arxivId: string;
  url: string;
  pdfUrl: string;
  title: string;
  authors: string;
  year: string;
  abstract: string;
}

export function extractArxivId(input: string): string | null {
  const m = /(?:arxiv\.org\/(?:abs|pdf)\/|arXiv:)?(\d{4}\.\d{4,5})(?:v\d+)?/i.exec(input);
  return m ? m[1]! : null;
}

/** Fast, mainland-China-friendly arXiv metadata fetcher via https://arxiv.org/abs/<id>. */
export async function fetchArxivMetadata(arxivIdOrUrl: string): Promise<ArxivMetadata | null> {
  const arxivId = extractArxivId(arxivIdOrUrl);
  if (!arxivId) return null;
  const absUrl = `https://arxiv.org/abs/${arxivId}`;
  const pdfUrl = `https://arxiv.org/pdf/${arxivId}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const res = await fetch(absUrl, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; WANGverleaf/1.0)" },
      signal: controller.signal
    });
    if (!res.ok) return null;
    const html = await res.text();
    const titleMatch = /<meta\s+name="citation_title"\s+content="([^"]+)"/i.exec(html);
    if (!titleMatch) return null;
    const title = decodeHtmlEntities(titleMatch[1]!);
    const authorMatches = [...html.matchAll(/<meta\s+name="citation_author"\s+content="([^"]+)"/gi)];
    const authorList = authorMatches.map((m) => decodeHtmlEntities(m[1]!));
    const authors = authorList.length > 5
      ? `${authorList.slice(0, 5).join(", ")} et al.`
      : authorList.join(", ");
    const dateMatch = /<meta\s+name="citation_date"\s+content="(\d{4})/i.exec(html);
    const year = dateMatch ? dateMatch[1]! : `20${arxivId.slice(0, 2)}`;
    const absMatch = /<blockquote\s+class="abstract[^"]*"[^>]*>([\s\S]*?)<\/blockquote>/i.exec(html);
    const abstract = absMatch
      ? decodeHtmlEntities(absMatch[1]!.replace(/<span[^>]*class="descriptor"[^>]*>[\s\S]*?<\/span>/i, "").replace(/<[^>]+>/g, " "))
      : "";
    return { arxivId, url: absUrl, pdfUrl, title, authors, year, abstract };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
