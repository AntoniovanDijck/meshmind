/**
 * recency_engine.ts — Recency-focused external research (expanded).
 *
 * Conceptualized from `last30days-skill`. Keyless sources, fail-soft per source,
 * date-windowed. Now with more sources, relevance reranking, dedupe, and HN
 * comment enrichment so the top stories carry real discussion signal.
 *
 * Ranking: BM25 relevance, per-source engagement percentiles, recency and
 * cross-source corroboration, merged with Reciprocal Rank Fusion and
 * diversified with MMR (ranking.ts).
 *
 * Sources (all keyless / no API token):
 *   hackernews  → Algolia search + comment enrichment
 *   reddit      → search.json with an RSS fallback (the load-bearing path)
 *   github      → public search API (recently-pushed repos)
 *   web         → DuckDuckGo HTML
 *   lobsters    → lobste.rs search.json
 *   bluesky     → public.api.bsky.app searchPosts
 *   stackoverflow → api.stackexchange.com advanced search
 *   lemmy       → lemmy.world api/v3/search
 */

import { replaceTags } from "./crusher.js";
import { getCache, putCache } from "./store.js";
import { bm25, clusterBySimilarity, jaccard, mmrOrder, percentileWithin, rrf } from "./ranking.js";

export type Source =
  | "hackernews"
  | "reddit"
  | "github"
  | "web"
  | "lobsters"
  | "bluesky"
  | "stackoverflow"
  | "lemmy"
  | "devto"
  | "github_issues"
  | "mastodon"
  | "youtube";

export const ALL_SOURCES: Source[] = [
  "hackernews",
  "reddit",
  "github",
  "web",
  "lobsters",
  "bluesky",
  "stackoverflow",
  "lemmy",
  "devto",
  "github_issues",
  "mastodon",
  "youtube",
];

export interface ResearchItem {
  source: Source;
  title: string;
  url: string;
  text: string;
  score?: number;
  comments?: number;
  author?: string;
  createdAt?: string;
  relevance?: number; // 0..1 token-overlap with topic (set during rerank)
}

export interface Theme {
  label: string; // representative phrase
  keywords: string[];
  sources: Source[]; // distinct sources that surfaced this theme
  itemCount: number;
  corroborated: boolean; // surfaced by >= 2 distinct sources
}

export interface Entity {
  term: string;
  count: number; // occurrences across items
  sources: Source[]; // distinct sources mentioning it
}

/** An entity mentioned unusually often in the last 7 days of the window. */
export interface Trend {
  term: string;
  recent: number; // dated items in the last 7 days mentioning it
  earlier: number; // dated items earlier in the window
  /** Mentions per day recently ÷ per day earlier (add-one smoothed). */
  ratio: number;
}

export interface ResearchResult {
  topic: string;
  windowDays: number;
  fetchedAt: string;
  sources: Source[];
  itemCount: number;
  items: ResearchItem[];
  entities: Entity[]; // salient named entities / keywords across results
  trending: Trend[]; // entities rising in the last 7 days (burst detection)
  themes: Theme[];
  cached?: boolean; // served from the local TTL cache
  errors: Record<string, string>;
}

const UA = "Mozilla/5.0 (compatible; meshmind; +https://github.com/AntoniovanDijck/meshmind)";
const DEFAULT_TIMEOUT_MS = 20_000;
/** Upper bound on any single response body, so one source can't exhaust memory. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** Read a response body, aborting once it exceeds MAX_RESPONSE_BYTES. */
async function readCapped(res: Response, url: string): Promise<string> {
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error(`response over ${MAX_RESPONSE_BYTES} bytes for ${url}`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Only http(s) links are passed on to the agent (no javascript:/data:/file:). */
function safeUrl(u: unknown): string {
  if (typeof u !== "string") return "";
  try {
    const parsed = new URL(u);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}

async function httpGet(url: string, accept = "application/json"): Promise<string> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), DEFAULT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: accept },
      signal: ctrl.signal,
      redirect: "follow",
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return await readCapped(res, url);
  } finally {
    clearTimeout(t);
  }
}

function daysAgoUnix(days: number): number {
  return Math.floor((Date.now() - days * 86_400_000) / 1000);
}

/** True when a timestamp is inside the trailing window (unknown dates pass). */
function inWindow(when: unknown, windowDays: number): boolean {
  if (when == null) return true;
  const t = new Date(when as string | number).getTime();
  return Number.isNaN(t) || t >= Date.now() - windowDays * 86_400_000;
}

function stripTags(s: string): string {
  return replaceTags(s)
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/* ---- Hacker News + comment enrichment ----------------------------------- */
async function enrichHnComments(objectID: string, max = 3): Promise<string> {
  try {
    const body = await httpGet(`https://hn.algolia.com/api/v1/items/${objectID}`);
    const json = JSON.parse(body);
    const out: string[] = [];
    const walk = (node: any) => {
      if (out.length >= max) return;
      for (const child of node.children ?? []) {
        if (child.text) out.push(stripTags(child.text).slice(0, 280));
        if (out.length >= max) return;
        walk(child);
      }
    };
    walk(json);
    return out.length ? "\nTop comments: " + out.join(" ||| ") : "";
  } catch {
    return "";
  }
}

async function fetchHackerNews(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  const since = daysAgoUnix(windowDays);
  const params = new URLSearchParams({
    query: topic,
    tags: "story",
    numericFilters: `created_at_i>${since},points>2`,
    hitsPerPage: String(limit),
  });
  const body = await httpGet(`https://hn.algolia.com/api/v1/search?${params}`);
  const hits: any[] = JSON.parse(body).hits ?? [];

  // Enrich the top 3 by points with their hottest comments.
  const top = [...hits].sort((a, b) => (b.points ?? 0) - (a.points ?? 0)).slice(0, 3);
  const enriched = new Map<string, string>();
  await Promise.all(
    top.map(async (h) => enriched.set(h.objectID, await enrichHnComments(h.objectID))),
  );

  return hits.map((h) => ({
    source: "hackernews" as const,
    title: h.title ?? h.story_title ?? "(untitled)",
    url: h.url ?? `https://news.ycombinator.com/item?id=${h.objectID}`,
    text:
      stripTags(h.story_text ?? h.comment_text ?? h.title ?? "") + (enriched.get(h.objectID) ?? ""),
    score: h.points,
    comments: h.num_comments,
    author: h.author,
    createdAt: h.created_at,
  }));
}

/* ---- Reddit (search.json + RSS fallback) -------------------------------- */
async function fetchRedditJson(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  const params = new URLSearchParams({
    q: topic,
    sort: "new",
    limit: String(limit),
    t: redditRange(windowDays),
    restrict_sr: "false",
  });
  const body = await httpGet(`https://www.reddit.com/search.json?${params}`);
  const cutoff = daysAgoUnix(windowDays);
  const children: any[] = JSON.parse(body)?.data?.children ?? [];
  return children
    .map((c) => c.data)
    .filter((d) => (d.created_utc ?? 0) >= cutoff)
    .map((d) => ({
      source: "reddit" as const,
      title: d.title ?? "(untitled)",
      url: `https://www.reddit.com${d.permalink}`,
      text: stripTags(d.selftext ?? "").slice(0, 1200),
      score: d.score,
      comments: d.num_comments,
      author: d.author,
      createdAt: new Date((d.created_utc ?? 0) * 1000).toISOString(),
    }));
}

function redditRange(windowDays: number): string {
  return windowDays <= 7 ? "week" : windowDays <= 31 ? "month" : "year";
}

async function fetchRedditRss(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  // Keyless RSS search — the residential-safe fallback when .json 403s.
  const url =
    `https://www.reddit.com/search.rss?q=${encodeURIComponent(topic)}` +
    `&sort=new&limit=${limit}&t=${redditRange(windowDays)}`;
  const cutoff = daysAgoUnix(windowDays) * 1000;
  const body = await httpGet(url, "application/rss+xml, application/xml, text/xml");
  const items: ResearchItem[] = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(body)) !== null && items.length < limit) {
    const entry = m[1];
    const title = (entry.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] ?? "(untitled)";
    const link = (entry.match(/<link[^>]*href="([^"]+)"/) || [])[1] ?? "";
    const updated = (entry.match(/<updated>([\s\S]*?)<\/updated>/) || [])[1];
    const content = (entry.match(/<content[^>]*>([\s\S]*?)<\/content>/) || [])[1] ?? "";
    const when = updated ? Date.parse(updated) : NaN;
    if (!Number.isNaN(when) && when < cutoff) continue; // outside the window
    items.push({
      source: "reddit",
      title: stripTags(title),
      url: link,
      text: stripTags(content).slice(0, 800),
      createdAt: updated,
    });
  }
  return items;
}

async function fetchReddit(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  try {
    const json = await fetchRedditJson(topic, windowDays, limit);
    if (json.length) return json;
  } catch {
    /* fall through to RSS */
  }
  return fetchRedditRss(topic, windowDays, limit);
}

/* ---- GitHub ------------------------------------------------------------- */
async function fetchGitHub(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  const sinceDate = new Date(Date.now() - windowDays * 86_400_000).toISOString().slice(0, 10);
  const q = encodeURIComponent(`${topic} pushed:>=${sinceDate}`);
  const url = `https://api.github.com/search/repositories?q=${q}&sort=updated&order=desc&per_page=${limit}`;
  const items: any[] = JSON.parse(await httpGet(url, "application/vnd.github+json")).items ?? [];
  return items.map((r) => ({
    source: "github" as const,
    title: r.full_name,
    url: r.html_url,
    text: stripTags(r.description ?? ""),
    score: r.stargazers_count,
    comments: r.open_issues_count,
    author: r.owner?.login,
    createdAt: r.pushed_at,
  }));
}

/* ---- Web (DuckDuckGo HTML) ---------------------------------------------- */
async function fetchWeb(topic: string, windowDays: number, limit: number): Promise<ResearchItem[]> {
  // DuckDuckGo's date filter only knows day/week/month/year buckets.
  const df = windowDays <= 1 ? "d" : windowDays <= 7 ? "w" : windowDays <= 31 ? "m" : "y";
  const body = await httpGet(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(topic)}&df=${df}`,
    "text/html",
  );
  const items: ResearchItem[] = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null && items.length < limit) {
    let href = m[1];
    const dec = href.match(/uddg=([^&]+)/);
    if (dec) {
      try {
        href = decodeURIComponent(dec[1]);
      } catch {
        continue; // malformed redirect target — skip the result, keep the source
      }
    }
    if (href.startsWith("//")) href = "https:" + href;
    items.push({ source: "web", title: stripTags(m[2]), url: href, text: "" });
  }
  return items;
}

/* ---- Lobsters ----------------------------------------------------------- */
async function fetchLobsters(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  // search.json is flaky (400s on many queries); the newest.json feed is stable
  // and keyless. Pull the recent firehose and filter to topic tokens locally.
  const arr: any[] = JSON.parse(await httpGet("https://lobste.rs/newest.json"));
  const terms = (topic.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2);
  const match = (s: any) => {
    const hay = `${s.title ?? ""} ${(s.tags ?? []).join(" ")} ${s.description ?? ""}`.toLowerCase();
    return terms.length === 0 || terms.some((t) => hay.includes(t));
  };
  return (Array.isArray(arr) ? arr : [])
    .filter(match)
    .filter((s) => inWindow(s.created_at, windowDays))
    .slice(0, limit)
    .map((s) => ({
      source: "lobsters" as const,
      title: s.title ?? "(untitled)",
      url: s.url || s.short_id_url,
      text: stripTags(s.description ?? ""),
      score: s.score,
      comments: s.comment_count,
      author: s.submitter_user?.username ?? s.submitter_user,
      createdAt: s.created_at,
    }));
}

/* ---- Bluesky (public) --------------------------------------------------- */
async function fetchBluesky(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  const since = new Date(Date.now() - windowDays * 86_400_000).toISOString();
  const url =
    `https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts` +
    `?q=${encodeURIComponent(topic)}&limit=${limit}&sort=latest&since=${encodeURIComponent(since)}`;
  const posts: any[] = JSON.parse(await httpGet(url)).posts ?? [];
  return posts.map((p) => ({
    source: "bluesky" as const,
    title: stripTags(p.record?.text ?? "").slice(0, 100) || "(post)",
    url: `https://bsky.app/profile/${p.author?.handle}/post/${(p.uri ?? "").split("/").pop()}`,
    text: stripTags(p.record?.text ?? ""),
    score: p.likeCount,
    comments: p.replyCount,
    author: p.author?.handle,
    createdAt: p.record?.createdAt ?? p.indexedAt,
  }));
}

/* ---- Stack Overflow ----------------------------------------------------- */
async function fetchStackOverflow(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  const fromDate = daysAgoUnix(windowDays);
  const url =
    `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=creation` +
    `&q=${encodeURIComponent(topic)}&fromdate=${fromDate}&pagesize=${limit}&site=stackoverflow`;
  const items: any[] = JSON.parse(await httpGet(url)).items ?? [];
  return items.map((q) => ({
    source: "stackoverflow" as const,
    title: stripTags(q.title ?? "(untitled)"),
    url: q.link,
    text: (q.tags ?? []).join(", "),
    score: q.score,
    comments: q.answer_count,
    author: q.owner?.display_name,
    createdAt: new Date((q.creation_date ?? 0) * 1000).toISOString(),
  }));
}

/* ---- Lemmy -------------------------------------------------------------- */
async function fetchLemmy(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  const url = `https://lemmy.world/api/v3/search?q=${encodeURIComponent(topic)}&type_=Posts&sort=New&limit=${limit}`;
  const posts: any[] = JSON.parse(await httpGet(url)).posts ?? [];
  return posts
    .filter((p) => inWindow(p.post?.published, windowDays))
    .map((p) => ({
      source: "lemmy" as const,
      title: p.post?.name ?? "(untitled)",
      url: p.post?.url || p.post?.ap_id,
      text: stripTags(p.post?.body ?? "").slice(0, 800),
      score: p.counts?.score,
      comments: p.counts?.comments,
      author: p.creator?.name,
      createdAt: p.post?.published,
    }));
}

/* ---- Dev.to ------------------------------------------------------------- */
async function fetchDevto(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  // Dev.to has no full-text search API; pull recent top articles and filter to
  // topic tokens client-side (keyless, stable).
  const url = `https://dev.to/api/articles?per_page=100&top=${windowDays}`;
  const arr: any[] = JSON.parse(await httpGet(url));
  const terms = (topic.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2);
  const match = (a: any) => {
    const hay =
      `${a.title ?? ""} ${(a.tag_list ?? []).join(" ")} ${a.description ?? ""}`.toLowerCase();
    return terms.length === 0 || terms.some((t) => hay.includes(t));
  };
  return (Array.isArray(arr) ? arr : [])
    .filter(match)
    .slice(0, limit)
    .map((a) => ({
      source: "devto" as const,
      title: a.title ?? "(untitled)",
      url: a.url,
      text: stripTags(a.description ?? ""),
      score: a.positive_reactions_count,
      comments: a.comments_count,
      author: a.user?.username,
      createdAt: a.published_at,
    }));
}

/* ---- GitHub issues (recent activity) ------------------------------------ */
async function fetchGitHubIssues(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  const sinceDate = new Date(Date.now() - windowDays * 86_400_000).toISOString().slice(0, 10);
  const q = encodeURIComponent(`${topic} in:title,body created:>=${sinceDate}`);
  const url = `https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=${limit}`;
  const items: any[] = JSON.parse(await httpGet(url, "application/vnd.github+json")).items ?? [];
  return items.map((i) => ({
    source: "github_issues" as const,
    title: i.title,
    url: i.html_url,
    text: stripTags((i.body ?? "").slice(0, 600)),
    score: i.reactions?.total_count,
    comments: i.comments,
    author: i.user?.login,
    createdAt: i.created_at,
  }));
}

/* ---- Mastodon (public search on a large instance) ----------------------- */
async function fetchMastodon(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  // Tag timelines are public + keyless. Use the first topic token as the tag.
  const tag = (topic.toLowerCase().match(/[a-z0-9]+/g) ?? ["news"])[0];
  const url = `https://mastodon.social/api/v1/timelines/tag/${encodeURIComponent(tag)}?limit=${limit}`;
  const arr: any[] = JSON.parse(await httpGet(url));
  const cutoff = daysAgoUnix(windowDays) * 1000;
  return (Array.isArray(arr) ? arr : [])
    .filter((s) => new Date(s.created_at ?? 0).getTime() >= cutoff)
    .map((s) => ({
      source: "mastodon" as const,
      title: stripTags(s.content ?? "").slice(0, 100) || "(toot)",
      url: s.url ?? s.uri,
      text: stripTags(s.content ?? ""),
      score: s.favourites_count,
      comments: s.replies_count,
      author: s.account?.acct,
      createdAt: s.created_at,
    }));
}

/* ---- YouTube (keyless via Piped mirrors; RSS needs a channel id) --------- */
const PIPED_INSTANCES = [
  "https://pipedapi.kavin.rocks",
  "https://pipedapi.adminforge.de",
  "https://api.piped.private.coffee",
];
async function fetchYouTube(
  topic: string,
  windowDays: number,
  limit: number,
): Promise<ResearchItem[]> {
  let lastErr: unknown;
  for (const base of PIPED_INSTANCES) {
    try {
      const url = `${base}/search?q=${encodeURIComponent(topic)}&filter=videos`;
      const json = JSON.parse(await httpGet(url));
      const cutoff = Date.now() - windowDays * 86_400_000;
      const vids: any[] = json.items ?? json ?? [];
      return (
        vids
          .filter((v) => (v.type ?? "stream") === "stream")
          // uploaded is ms epoch on Piped; -1 when unknown → keep (best-effort).
          .filter((v) => (v.uploaded ?? -1) === -1 || v.uploaded >= cutoff)
          .slice(0, limit)
          .map((v) => ({
            source: "youtube" as const,
            title: v.title ?? "(video)",
            url: v.url?.startsWith("http") ? v.url : `https://www.youtube.com${v.url ?? ""}`,
            text: stripTags(v.shortDescription ?? v.uploaderName ?? ""),
            score: v.views,
            author: v.uploaderName,
            createdAt:
              v.uploaded && v.uploaded > 0 ? new Date(v.uploaded).toISOString() : v.uploadedDate,
          }))
      );
    } catch (e) {
      lastErr = e; // try next mirror
    }
  }
  throw new Error(`all Piped mirrors failed: ${String((lastErr as Error)?.message ?? lastErr)}`);
}

const FETCHERS: Record<Source, (t: string, w: number, l: number) => Promise<ResearchItem[]>> = {
  hackernews: fetchHackerNews,
  reddit: fetchReddit,
  github: fetchGitHub,
  web: fetchWeb,
  lobsters: fetchLobsters,
  bluesky: fetchBluesky,
  stackoverflow: fetchStackOverflow,
  lemmy: fetchLemmy,
  devto: fetchDevto,
  github_issues: fetchGitHubIssues,
  mastodon: fetchMastodon,
  youtube: fetchYouTube,
};

/* ---- relevance reranking + dedupe --------------------------------------- */
const STOP = new Set(["the", "a", "an", "of", "to", "in", "for", "and", "or", "is", "on", "with"]);

function tokenize(s: string): Set<string> {
  return new Set(
    (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)),
  );
}

function tokenList(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w));
}

/**
 * Relevance in 0..1: half query coverage (what fraction of the topic's words
 * the item mentions at all), half BM25 normalized to the best item, so rare
 * topic words weigh more than common ones. Title words count twice.
 */
export function scoreRelevance(topic: string, items: ResearchItem[]): void {
  const q = [...tokenize(topic)];
  if (q.length === 0) {
    for (const it of items) it.relevance = 0;
    return;
  }
  const docs = items.map((it) => {
    const title = tokenList(it.title);
    return [...title, ...title, ...tokenList(it.text)];
  });
  const raw = bm25(q, docs);
  const max = Math.max(0, ...raw);
  items.forEach((it, i) => {
    const present = new Set(docs[i]);
    const coverage = q.filter((t) => present.has(t)).length / q.length;
    const b = max > 0 ? raw[i] / max : 0;
    it.relevance = Math.round((0.5 * coverage + 0.5 * b) * 100) / 100;
  });
}

const TRACKING_PARAM = /^(utm_\w+|ref|ref_src|ref_source|source|fbclid|gclid|si|share_id)$/i;

/**
 * Canonical form for dedupe. The query string is part of a page's identity
 * (`item?id=1` vs `item?id=2`, `watch?v=…`), so only the fragment and known
 * tracking parameters are dropped — never the whole query.
 */
export function normalizeUrl(u: string): string {
  try {
    const url = new URL(u);
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAM.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    const query = url.searchParams.toString();
    const pathname = url.pathname.replace(/\/+$/, "");
    return `${url.host.replace(/^www\./, "")}${pathname}${query ? `?${query}` : ""}`;
  } catch {
    return u.replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
  }
}

export function dedupe(items: ResearchItem[]): ResearchItem[] {
  const seenUrl = new Set<string>();
  const seenTitle = new Set<string>();
  const out: ResearchItem[] = [];
  for (const it of items) {
    const u = it.url ? normalizeUrl(it.url) : "";
    const t = it.title.toLowerCase().replace(/\s+/g, " ").trim();
    if (u && seenUrl.has(u)) continue;
    if (t && seenTitle.has(t)) continue;
    if (u) seenUrl.add(u);
    if (t) seenTitle.add(t);
    out.push(it);
  }
  return out;
}

/* ---- entity / keyword extraction ---------------------------------------- */
/**
 * Algorithmic entity extraction (no NER model). Pulls two signal classes:
 *   - proper-noun phrases: runs of Capitalized words (products, projects, orgs)
 *   - technical tokens: CamelCase, snake_case, dotted, or version-like terms
 * Ranks by frequency × source-spread (a term seen across sources scores higher).
 */
const ENTITY_FILLER = new Set([
  "the",
  "this",
  "that",
  "these",
  "those",
  "introduction",
  "overview",
  "guide",
  "tutorial",
  "how",
  "why",
  "what",
  "when",
  "new",
  "best",
  "top",
  "using",
  "use",
  "first",
  "last",
  "next",
  "more",
  "about",
  "with",
  "from",
  "your",
  "our",
  "their",
  "show",
  "tell",
  "ask",
  "update",
  "release",
  "version",
  "part",
  "post",
  "article",
]);

function extractEntities(
  items: ResearchItem[],
  topic: string,
): {
  entities: Entity[];
  itemsByTerm: Map<string, Set<ResearchItem>>;
  display: Map<string, string>;
} {
  const topicTokens = tokenize(topic);
  const byTerm = new Map<string, { count: number; sources: Set<Source> }>();
  const itemsByTerm = new Map<string, Set<ResearchItem>>();
  let current: ResearchItem | null = null;

  const bump = (raw: string, src: Source) => {
    const term = raw.trim();
    if (term.length < 3 || term.length > 40) return;
    const key = term.toLowerCase();
    if (topicTokens.has(key)) return; // the query itself isn't an "entity"
    // Reject single-word filler (capitalized sentence-starters, generic nouns).
    if (!/[\s.:_-]/.test(term) && ENTITY_FILLER.has(key)) return;
    const e = byTerm.get(key) ?? { count: 0, sources: new Set<Source>() };
    e.count++;
    e.sources.add(src);
    byTerm.set(key, e);
    if (current) {
      const set = itemsByTerm.get(key) ?? new Set<ResearchItem>();
      set.add(current);
      itemsByTerm.set(key, set);
    }
    // preserve a display-cased variant
    if (!display.has(key)) display.set(key, term);
  };
  const display = new Map<string, string>();

  const properNoun = /\b([A-Z][a-zA-Z0-9]+(?:\s+[A-Z][a-zA-Z0-9]+){0,2})\b/g;
  const techToken = /\b([a-z]+[A-Z]\w+|\w+(?:[._-]\w+)+|v?\d+\.\d+(?:\.\d+)?)\b/g;

  for (const it of items) {
    current = it;
    const hay = `${it.title} ${it.text}`;
    let m: RegExpExecArray | null;
    properNoun.lastIndex = 0;
    while ((m = properNoun.exec(hay)) !== null) bump(m[1], it.source);
    techToken.lastIndex = 0;
    while ((m = techToken.exec(hay)) !== null) bump(m[1], it.source);
  }

  const entities = [...byTerm.entries()]
    .map(([key, v]) => ({ term: display.get(key)!, count: v.count, sources: [...v.sources] }))
    .filter((e) => e.count >= 2 || e.sources.length >= 2)
    .sort((a, b) => b.sources.length * 5 + b.count - (a.sources.length * 5 + a.count))
    .slice(0, 15);
  return { entities, itemsByTerm, display };
}

const RECENT_DAYS = 7;

/**
 * Burst detection, simplified from Kleinberg (KDD 2002) to a two-state rate
 * comparison: mentions per day in the last 7 days against the rest of the
 * window, add-one smoothed. A term trends when it has ≥ 2 recent items and at
 * least doubled its rate. Needs a window longer than 7 days.
 */
export function detectTrends(
  itemsByTerm: Map<string, Set<ResearchItem>>,
  display: Map<string, string>,
  windowDays: number,
  now = Date.now(),
): Trend[] {
  if (windowDays <= RECENT_DAYS) return [];
  const cut = now - RECENT_DAYS * 86_400_000;
  const earlierDays = windowDays - RECENT_DAYS;
  const out: Trend[] = [];
  for (const [key, set] of itemsByTerm) {
    let recent = 0;
    let earlier = 0;
    for (const it of set) {
      const t = it.createdAt ? Date.parse(it.createdAt) : NaN;
      if (!Number.isFinite(t)) continue;
      if (t >= cut) recent++;
      else earlier++;
    }
    if (recent < 2) continue;
    const ratio = (recent + 1) / RECENT_DAYS / ((earlier + 1) / earlierDays);
    if (ratio < 2) continue;
    out.push({
      term: display.get(key) ?? key,
      recent,
      earlier,
      ratio: Math.round(ratio * 10) / 10,
    });
  }
  return out.sort((a, b) => b.ratio - a.ratio || b.recent - a.recent).slice(0, 8);
}

/* ---- fusion: cross-source theme clustering ------------------------------ */
/** Titles this similar (Jaccard on significant words) belong to one theme. */
const THEME_SIMILARITY = 0.3;

/**
 * Clusters item titles into "themes" with union-find over pairwise Jaccard
 * (order-independent, unlike a greedy pass). A theme surfaced by >= 2
 * distinct sources is "corroborated": independent communities are talking
 * about the same thing, which is a strong recency signal. Returns themes plus
 * a per-item corroboration map for rank boosting.
 */
export function fuse(items: ResearchItem[]): { themes: Theme[]; boost: Map<ResearchItem, number> } {
  const toks = items.map((it) => tokenize(it.title));
  // Pairs must share at least two significant words, so two-word titles
  // can't merge on one common term.
  const sim = (i: number, j: number) => {
    const s = jaccard(toks[i], toks[j]);
    if (s === 0) return 0;
    let shared = 0;
    for (const t of toks[i]) if (toks[j].has(t)) shared++;
    return shared >= 2 ? s : 0;
  };
  const clusters = clusterBySimilarity(items.length, sim, THEME_SIMILARITY);

  const boost = new Map<ResearchItem, number>();
  const themes: Theme[] = [];
  for (const c of clusters) {
    if (c.length < 2) continue; // singletons aren't themes
    const members = c.map((i) => items[i]);
    const sources = [...new Set(members.map((m) => m.source))];
    const corroborated = sources.length >= 2;
    for (const m of members) boost.set(m, (corroborated ? 1 : 0.4) * Math.log2(members.length + 1));
    // Label with the most relevant member; keywords are the words most members share.
    const lead = [...members].sort((a, b) => (b.relevance ?? 0) - (a.relevance ?? 0))[0];
    const freq = new Map<string, number>();
    for (const i of c) for (const t of toks[i]) freq.set(t, (freq.get(t) ?? 0) + 1);
    const keywords = [...freq.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 6)
      .map(([t]) => t);
    themes.push({
      label: lead.title.slice(0, 80),
      keywords,
      sources,
      itemCount: members.length,
      corroborated,
    });
  }
  themes.sort(
    (a, b) => Number(b.corroborated) - Number(a.corroborated) || b.itemCount - a.itemCount,
  );
  return { themes, boost };
}

/**
 * Final ordering: weighted Reciprocal Rank Fusion over four signals, then MMR
 * so near-identical stories don't crowd the top.
 *
 *   relevance      (BM25 + coverage)                   weight 2
 *   engagement     percentile *within its own source*  weight 1
 *   recency        newer first                         weight 0.5
 *   corroboration  theme boost from fuse()             weight 1
 */
export function rankItems(
  items: ResearchItem[],
  boost: Map<ResearchItem, number> = new Map(),
  now = Date.now(),
): ResearchItem[] {
  if (items.length < 2) return items;
  const engagement = percentileWithin(
    items.map((it) => Math.log10((it.score ?? 0) + (it.comments ?? 0) + 1)),
    items.map((it) => it.source),
  );
  const age = items.map((it) => {
    const t = it.createdAt ? Date.parse(it.createdAt) : NaN;
    return Number.isFinite(t) ? -(now - t) : -Infinity;
  });
  const fused = rrf([
    { values: items.map((it) => it.relevance ?? 0), weight: 2 },
    { values: engagement, weight: 1 },
    { values: age, weight: 0.5 },
    { values: items.map((it) => boost.get(it) ?? 0), weight: 1 },
  ]);
  // Items that don't mention the topic at all sink below every item that does.
  const scores = fused.map((s, i) => ((items[i].relevance ?? 0) > 0 ? s : s - 1));
  const toks = items.map((it) => tokenize(it.title));
  return mmrOrder(scores, (i, j) => jaccard(toks[i], toks[j])).map((i) => items[i]);
}

export interface ResearchOptions {
  windowDays?: number;
  sources?: Source[];
  perSource?: number;
  /** Skip the TTL cache and fetch fresh. */
  fresh?: boolean;
}

/**
 * Seconds a research result stays fresh in the local cache. Repeating a
 * question inside a session is then free and spares public APIs' rate
 * limits. MESHMIND_RESEARCH_TTL=0 turns the cache off.
 */
function researchTtlMs(): number {
  const raw = process.env.MESHMIND_RESEARCH_TTL;
  const secs = raw === undefined || raw === "" ? 3600 : Number(raw);
  return Number.isFinite(secs) && secs > 0 ? secs * 1000 : 0;
}

/** Run recency research across sources in parallel; rerank + dedupe; never throws. */
export async function research(
  topic: string,
  options: ResearchOptions = {},
): Promise<ResearchResult> {
  const windowDays = options.windowDays ?? 30;
  const sources = options.sources ?? ALL_SOURCES;
  const perSource = options.perSource ?? 10;

  const ttl = researchTtlMs();
  const cacheKey = JSON.stringify([
    topic.trim().toLowerCase(),
    windowDays,
    [...sources].sort(),
    perSource,
  ]);
  if (ttl > 0 && !options.fresh) {
    const hit = getCache<ResearchResult>("research", cacheKey, ttl);
    if (hit) return { ...hit, cached: true };
  }

  const errors: Record<string, string> = {};
  const settled = await Promise.allSettled(
    sources.map((s) => FETCHERS[s](topic, windowDays, perSource)),
  );

  let items: ResearchItem[] = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") {
      for (const it of r.value) items.push({ ...it, url: safeUrl(it.url) });
    } else errors[sources[i]] = String(r.reason?.message ?? r.reason);
  });

  // Dedupe, score relevance (BM25 + coverage), fuse into themes, then rank
  // with Reciprocal Rank Fusion + MMR (see rankItems).
  items = dedupe(items);
  scoreRelevance(topic, items);

  const { entities, itemsByTerm, display } = extractEntities(items, topic);
  const trending = detectTrends(itemsByTerm, display, windowDays);
  const { themes, boost } = fuse(items);
  items = rankItems(items, boost);

  const result: ResearchResult = {
    topic,
    windowDays,
    fetchedAt: new Date().toISOString(),
    sources,
    itemCount: items.length,
    items,
    entities,
    trending,
    themes,
    errors,
  };
  // Don't cache a run where everything failed (offline, blocked): retry next time.
  if (ttl > 0 && items.length > 0) putCache("research", cacheKey, result);
  return result;
}

export function researchToText(result: ResearchResult): string {
  const lines: string[] = [
    `# Research: ${result.topic} (last ${result.windowDays} days)`,
    `fetched=${result.fetchedAt}${result.cached ? " (cached)" : ""} items=${result.itemCount} sources=[${result.sources.join(",")}]`,
    ``,
  ];
  if (result.entities.length) {
    lines.push(`## Key entities`);
    lines.push(
      result.entities.map((e) => `${e.term}(${e.count}/${e.sources.length}src)`).join(", "),
    );
    lines.push("");
  }
  if (result.trending?.length) {
    lines.push(`## Trending (last 7 days vs. earlier in the window)`);
    lines.push(
      result.trending
        .map((t) => `${t.term} ↑${t.ratio}x (${t.recent} recent / ${t.earlier} earlier)`)
        .join(", "),
    );
    lines.push("");
  }
  if (result.themes.length) {
    lines.push(`## Themes (fused across sources)`);
    for (const t of result.themes.slice(0, 8)) {
      const mark = t.corroborated ? "✦ corroborated" : "·";
      lines.push(`- ${mark} [${t.sources.join("/")}] ${t.label} (${t.itemCount} items)`);
    }
    lines.push("");
  }
  for (const it of result.items) {
    const eng = [
      it.score != null ? `${it.score}pts` : "",
      it.comments != null ? `${it.comments}c` : "",
      it.relevance != null ? `rel=${it.relevance}` : "",
    ]
      .filter(Boolean)
      .join(" ");
    lines.push(`## [${it.source}] ${it.title} ${eng}`.trim());
    lines.push(it.url);
    if (it.createdAt) lines.push(`date: ${it.createdAt}`);
    if (it.text) lines.push(it.text);
    lines.push("");
  }
  if (Object.keys(result.errors).length) {
    lines.push(`## source errors`);
    for (const [k, v] of Object.entries(result.errors)) lines.push(`- ${k}: ${v}`);
  }
  return lines.join("\n");
}
