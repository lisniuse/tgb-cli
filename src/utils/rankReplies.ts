/** One observation of one topic. IDs stay strings even for long numeric IDs. */
export interface LikeReply {
  replyId: string;
  authorId: string;
  author: string;
  postedAt: string; // ISO UTC; page-only timestamps have minute precision
  likeCount: number;
  content: string;
  images: string[];
  quote?: { replyId?: string; authorId?: string; content: string };
}

export interface RankOptions {
  authorId: string;
  limit: number;
  source: "native" | "pages";
  declaredTotal: number | null;
  observedAt: string;
}

function compare(a: LikeReply, b: LikeReply): number {
  return b.likeCount - a.likeCount || Date.parse(a.postedAt) - Date.parse(b.postedAt) ||
    a.replyId.length - b.replyId.length || (a.replyId < b.replyId ? -1 : a.replyId === b.replyId ? 0 : 1);
}

/**
 * Callers bind the rows to one topic before ranking. A null row means an
 * unreadable record, not a zero-like reply. Never merge separate snapshots.
 */
export function rankReplies(rows: (LikeReply | null)[], options: RankOptions) {
  const { authorId, limit, source, declaredTotal, observedAt } = options;
  const cutoff = Date.parse(observedAt);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("每榜条数必须为正整数");
  if (!Number.isFinite(cutoff) || !/^[1-9]\d*$/.test(authorId)) throw new Error("快照时间或楼主 ID 无效");

  const byId = new Map<string, LikeReply>();
  const conflicts = new Set<string>();
  let invalid = 0;
  let descending = true;
  let last = Infinity;
  for (const row of rows) {
    if (!row || !/^[1-9]\d*$/.test(row.replyId) || !/^[1-9]\d*$/.test(row.authorId) ||
        !Number.isSafeInteger(row.likeCount) || row.likeCount < 0 ||
        !(Date.parse(row.postedAt) <= cutoff)) {
      invalid++;
      continue;
    }
    if (conflicts.has(row.replyId)) continue;
    const prior = byId.get(row.replyId);
    if (prior) {
      if (prior.authorId !== row.authorId || prior.likeCount !== row.likeCount ||
          prior.postedAt !== row.postedAt || prior.content !== row.content ||
          JSON.stringify(prior.images) !== JSON.stringify(row.images) || prior.quote?.replyId !== row.quote?.replyId ||
          prior.quote?.content !== row.quote?.content || prior.quote?.authorId !== row.quote?.authorId) {
        conflicts.add(row.replyId);
        byId.delete(row.replyId);
      }
      continue;
    }
    if (row.likeCount > last) descending = false;
    last = row.likeCount;
    byId.set(row.replyId, row);
  }

  const warnings: string[] = [];
  if (invalid) warnings.push(`有 ${invalid} 条记录字段不全、无效或晚于观测时间`);
  if (conflicts.size) warnings.push(`有 ${conflicts.size} 个回复 ID 的记录冲突，已排除`);
  const sorted = Array.from(byId.values()).sort(compare);
  const own = sorted.filter(row => row.authorId === authorId);
  const entire = declaredTotal !== null && sorted.length === declaredTotal;
  if (declaredTotal !== null && sorted.length > declaredTotal) warnings.push("有效回复数超过页面计数");
  if (!entire && source === "native" && !descending) warnings.push("原生榜顺序异常，无法验证截断边界");
  if (!entire && source === "pages") warnings.push(`分页可见 ${sorted.length} 条，页面标注 ${declaredTotal ?? "未知"} 条，无法确认全量`);

  // In a descending prefix, unseen rows can tie the *last visible score*.
  // The group cutoff must beat that score, not just the group's next row.
  const reliable = warnings.length === 0;
  function complete(group: LikeReply[]) {
    return reliable && (entire ||
      (source === "native" && descending && group.length >= limit && group[limit - 1].likeCount > last));
  }
  const allComplete = complete(sorted);
  const authorComplete = complete(own);
  if (!allComplete) warnings.push("全楼榜不完整，未能确认数量或同赞边界");
  if (!authorComplete) warnings.push("楼主榜不完整，未能确认数量或同赞边界");

  const all = sorted.slice(0, limit);
  const authors = own.slice(0, limit);
  const authorRanks = new Map(authors.map((r, i) => [r.replyId, i + 1]));
  const replies = sorted.flatMap((reply, i) => {
    const rankAll = i < limit ? i + 1 : null;
    const rankAuthor = authorRanks.get(reply.replyId) ?? null;
    if (!rankAll && !rankAuthor) return [];
    return [{ ...reply, isAuthor: reply.authorId === authorId, rankAll, rankAuthor }];
  });
  return {
    allComplete, authorComplete, warnings,
    boundary: {
      all: all[limit - 1]?.likeCount ?? null, author: authors[limit - 1]?.likeCount ?? null,
      lowestVisible: sorted.at(-1)?.likeCount ?? null,
    },
    counts: {
      visible: rows.length, unique: sorted.length, byAuthor: own.length,
      all: all.length, author: authors.length, overlap: all.length + authors.length - replies.length,
      merged: replies.length,
    },
    replies,
  };
}
