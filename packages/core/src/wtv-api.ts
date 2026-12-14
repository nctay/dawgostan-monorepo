import { z } from "zod";

export class WtvApiError extends Error {
  constructor(readonly status: number, wafAction: string | null) {
    super(`w.tv API failed: ${status}${wafAction ? ` waf=${wafAction}` : ""}`);
  }
}

export async function fetchWtvJson<T>(url: string, refererChannel: string, signal: AbortSignal, query: Record<string, string> = {}): Promise<T> {
  const requestUrl = new URL(url);
  for (const [key, value] of Object.entries({ user_lang: "en", platform: "web", ...query })) requestUrl.searchParams.set(key, value);
  const response = await fetch(requestUrl, { signal, headers: {
    accept: "application/json", "accept-language": "en-US,en;q=0.9", origin: "https://w.tv",
    referer: `https://w.tv/${encodeURIComponent(refererChannel)}/`,
    "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
  } });
  if (!response.ok) {
    await response.body?.cancel();
    throw new WtvApiError(response.status, response.headers.get("x-amzn-waf-action"));
  }
  return (await response.json()) as T;
}

const profileResponse = z.object({ profile: z.object({
  userId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), nickname: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
}) });

export async function fetchWtvProfileByNickname(nickname: string, signal: AbortSignal) {
  return profileResponse.parse(await fetchWtvJson(
    `https://profiles-service.w.tv/api/v1/profiles/by-nickname/${encodeURIComponent(nickname)}`, nickname, signal,
  ));
}
