import { createHash } from "node:crypto";
import { load } from "cheerio";
import { BASE_URL } from "../constants.ts";
import { http, TgbError, type TgbHttp } from "../http.ts";
import { extractImages, htmlToText } from "../utils/text.ts";
import { rankReplies, type LikeReply } from "../utils/rankReplies.ts";
import { parseTopicPage } from "./topic.ts";

type Reader = Pick<TgbHttp, "getText" | "requestJson" | "throttle">;

export interface LikeOptions {
  limit?: number;
  fallbackPages?: number;
  expectedAuthor?: string;
}

function id(value: unknown): string | undefined {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return;
  if (typeof value !== "number" && typeof value !== "string") return;
  if (/^[1-9]\d*$/.test(String(value))) return String(value);
}

function count(value: unknown) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function topicKey(input: string) {
  const match = input.trim().match(/^(?:https?:\/\/(?:www\.)?tgb\.cn\/a\/)?([a-z0-9]+)(?:-\d+)?\/?(?:[?#].*)?$/i);
  if (!match || /^\d+$/.test(match[1])) throw new TgbError("请提供新版主题帖 ID 或淘股吧文章链接");
  return match[1];
}

function shanghaiMinute(time: string): string {
  const stamp = Date.parse(time.replace(" ", "T") + ":00+08:00");
  return Number.isFinite(stamp) ? new Date(stamp).toISOString() : "";
}

function parsePage(html: string, key: string, page: number) {
  const $ = load(html);
  const nav = $("#usefulNav");
  const topicId = id(nav.attr("data-topic-id"));
  if (!topicId || nav.attr("data-new-topic-id") !== key) {
    throw new TgbError("未找到匹配的文章点赞榜入口，请检查访问权限或页面结构");
  }
  const body = $("#topic-read-body");
  const gated = /登录后?(?:可|才能)?查看(?:全文|完整内容)/.test($(".article-content, #first").text());
  if (gated) throw new TgbError("文章要求登录，无法确认正文完整性");
  if (body.length) $("#first").html(body.html() ?? "");
  const topic = parseTopicPage($, `${BASE_URL}/a/${key}`, page);
  const { newTopicId, url, title, author, authorId, content, images } = topic;
  const publishedAt = shanghaiMinute(topic.publishedAt);
  const linkedAuthor = $(".article-data .data-userid a[href]").first().attr("href")?.match(/\/blog\/(\d+)/)?.[1];
  if (linkedAuthor && linkedAuthor !== authorId) throw new TgbError("文章楼主身份冲突");
  if (!id(authorId) || !publishedAt || !content || title === "(无标题)") {
    throw new TgbError("文章正文、发布时间或楼主信息不完整，请检查登录状态");
  }
  const total = $(".article-data").text().match(/评论\s*(\d{1,3}(?:,\d{3})+|\d+)(?![\d,.万亿])/);
  const declaredTotal = count(total?.[1].replaceAll(",", "")) ?? null;
  const pager = $(".pc_fpag").first().text().match(/共\s*(\d+)\s*\/\s*(\d+)\s*页/);
  const contentHash = createHash("sha256").update(JSON.stringify([content, images])).digest("hex");
  const article = { topicId, newTopicId, url, title, author, authorId, publishedAt, content, images, contentHash };

  // Keep ordinary replies separate. Missing markup must never turn into a zero-like vote.
  function pageRows(): (LikeReply | null)[] {
    if ((page > 1 && !pager) || (pager && Number(pager[1]) !== page)) throw new TgbError("返回的评论页码不匹配");
    const blocks = $(".comment-data").toArray();
    if (blocks.length !== topic.replies.length) throw new TgbError("部分评论缺少正文节点");
    return topic.replies.map((reply, i) => {
      const element = $(blocks[i]);
      const blockAuthor = element.attr("class")?.match(/\buser_(\d+)\b/)?.[1];
      if (blockAuthor && blockAuthor !== reply.authorId) return null;
      const vote = element.find(".comment-data-button a[data-useful-num]").first();
      const likeCount = count(vote.attr("data-useful-num"));
      if (likeCount === undefined || vote.attr("data-reply-id") !== reply.replyId) return null;
      const quote = element.find(".comment-data-quote").first();
      const quoteAuthor = id(quote.find("a[data-user-id]").first().attr("data-user-id"));
      return {
        replyId: reply.replyId, authorId: reply.authorId, author: reply.author, likeCount,
        postedAt: shanghaiMinute(reply.time), content: reply.content, images: reply.images,
        quote: quote.length ? {
          authorId: quoteAuthor, content: htmlToText(quote.find(".data-quote-text").html()),
        } : undefined,
      };
    });
  }
  const specialFloors = new Map([["沙发", 1], ["板凳", 2], ["地板", 3]]);
  const floors = topic.replies.flatMap(r => {
    const n = specialFloors.get(r.floor) ??
      count(r.floor.match(/^第(\d+)楼$/)?.[1]);
    return n ? [n] : [];
  });
  return { article, floors, declaredTotal, pages: pager ? Number(pager[2]) : topic.totalPages, pageRows };
}

function fromNative(item: unknown, topicId: string, key: string): LikeReply | null {
  if (!item || typeof item !== "object") return null;
  const row = item as Record<string, unknown>;
  const replyId = id(row.replyID);
  const authorId = id(row.userID);
  const likeCount = count(row.usefulNum);
  const posted = count(row.postDate);
  if (id(row.topicID) !== topicId || (row.newTopicID && row.newTopicID !== key) ||
      !replyId || !authorId || likeCount === undefined || !posted ||
      posted < 1e12 || posted > 8.64e15 || typeof row.body !== "string") return null;

  const quoteId = id(row.quoteID);
  return {
    replyId, authorId, likeCount, author: typeof row.userName === "string" ? row.userName : "",
    postedAt: new Date(posted).toISOString(),
    content: htmlToText(row.body),
    images: /<img\b/i.test(row.body) ? extractImages(load(row.body), "body") : [],
    quote: quoteId ? {
      replyId: quoteId, authorId: id(row.quoteUserID),
      content: htmlToText(typeof row.quoteContent === "string" ? row.quoteContent : ""),
    } : undefined,
  };
}

// Floor numbers are diagnostics only. A gap does not identify its cause.
function floorCoverage(floors: number[], initialTotal: number | null, finalTotal: number | null) {
  const ranges: [number, number][] = [];
  let last = 0;
  for (const floor of floors.sort((a, b) => a - b)) {
    if (floor > last + 1) ranges.push([last + 1, floor - 1]);
    last = floor;
  }
  if (last && finalTotal && finalTotal > last) ranges.push([last + 1, finalTotal]);
  return { initialTotal, finalTotal, lastVisibleFloor: last || null, missingFloorRanges: ranges };
}

export async function fetchTopicLikes(input: string, options: LikeOptions = {}, client: Reader = http) {
  const key = topicKey(input);
  const { limit = 20, fallbackPages = 0, expectedAuthor } = options;
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(fallbackPages) || fallbackPages < 0) {
    throw new TgbError("每榜条数必须是正整数，补核页数必须是非负整数");
  }
  const url = `${BASE_URL}/a/${key}`;
  const startedAt = new Date().toISOString();
  await client.throttle();
  const first = parsePage(await client.getText(url, { referer: url }), key, 1);
  const { article } = first;
  const { topicId, authorId } = article;
  if (expectedAuthor && authorId !== expectedAuthor) throw new TgbError("主帖作者与指定博客不一致");
  await client.throttle();
  const response = await client.requestJson<{ status: boolean; dto: unknown[] }>(
    `/topic/getUsefulList?topicID=${topicId}&topicUserID=${authorId}`, { referer: url },
  );
  if (response?.status !== true || !Array.isArray(response.dto)) throw new TgbError("点赞榜响应格式无效");
  const nativeAt = new Date().toISOString();
  const nativeRows = response.dto.map(item => fromNative(item, topicId, key));
  const native = rankReplies(nativeRows, {
    authorId, limit, source: "native", declaredTotal: first.declaredTotal, observedAt: nativeAt,
  });

  function snapshot(
    source: "native" | "pages",
    result: typeof native,
    observedAt: string,
    declaredTotal: number | null,
    pagesRead: number,
    pageAudit?: ReturnType<typeof floorCoverage>,
  ) {
    const data = {
      article, limit, source, startedAt, observedAt, pagesRead, declaredTotal,
      pageAudit,
      native: { observedAt: nativeAt, counts: native.counts, boundary: native.boundary, allComplete: native.allComplete,
        authorComplete: native.authorComplete, warnings: native.warnings },
      ...result,
    };
    return { snapshotId: createHash("sha256").update(JSON.stringify(data)).digest("hex"), ...data };
  }

  if (!fallbackPages || (native.allComplete && native.authorComplete)) {
    return snapshot("native", native, nativeAt, first.declaredTotal, 1);
  }
  if (first.pages > fallbackPages) {
    const warnings = [...native.warnings, "评论页数超过补核上限，保留原生榜结果"];
    return snapshot("native", { ...native, warnings }, nativeAt, first.declaredTotal, 1);
  }

  // When the native list omits low scores, rerank a separate chronological
  // observation. Never fill missing rows by mixing two different like counts.
  const rows = first.pageRows();
  const floors = [...first.floors];
  let pages = first.pages;
  let declaredTotal = first.declaredTotal;
  for (let page = 2; page <= pages; page++) {
    await client.throttle();
    const html = await client.getText(`${url}-${page}?type=Z`, { referer: url });
    const next = parsePage(html, key, page);
    if (next.article.topicId !== topicId || next.article.authorId !== authorId ||
        next.article.contentHash !== article.contentHash) throw new TgbError("补核期间主题帖发生变化，请重新获取");
    rows.push(...next.pageRows());
    floors.push(...next.floors);
    declaredTotal = next.declaredTotal;
    if (next.pages > fallbackPages || next.pages < page) throw new TgbError("补核期间页数变化且超出范围");
    pages = next.pages;
  }
  const observedAt = new Date().toISOString();
  const verified = rankReplies(rows, { authorId, limit, source: "pages", declaredTotal, observedAt });
  const audit = floorCoverage(floors, first.declaredTotal, declaredTotal);
  if (audit.initialTotal !== audit.finalTotal || audit.missingFloorRanges.length) {
    verified.allComplete = verified.authorComplete = false;
    verified.warnings.push("分页读取期间总数变化或存在楼层缺口，请核对 pageAudit");
  }
  return snapshot("pages", verified, observedAt, declaredTotal, pages, audit);
}
