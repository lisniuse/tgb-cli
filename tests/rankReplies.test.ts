import { describe, expect, test } from "bun:test";
import { rankReplies, type LikeReply, type RankOptions } from "../src/utils/rankReplies.ts";

const defaults: RankOptions = {
  authorId: "1", limit: 3, source: "native", observedAt: "2025-01-01T11:00:00Z", declaredTotal: 5,
};

function row(replyId: number, authorId: number, likeCount: number, minute = replyId): LikeReply {
  return {
    replyId: String(replyId), authorId: String(authorId), likeCount, author: "同名用户",
    postedAt: `2025-01-01T10:${String(minute).padStart(2, "0")}:00Z`, content: "相同文本", images: [],
  };
}

const sample = [row(1, 1, 12), row(2, 2, 10), row(3, 1, 10), row(4, 3, 8), row(5, 1, 7)];

describe("两组独立排名", () => {
  test("保留双名次，不以昵称或内容去重，楼主候选来自整个榜单", () => {
    const r = rankReplies(sample, defaults);
    expect(r.replies.map(x => [x.replyId, x.rankAll, x.rankAuthor])).toEqual([
      ["1", 1, 1], ["2", 2, null], ["3", 3, 2], ["5", null, 3],
    ]);
    expect(r.counts).toMatchObject({ all: 3, author: 3, overlap: 2, merged: 4 });
    expect(r.allComplete && r.authorComplete).toBe(true);
  });

  test("同赞先按时间，再按任意长度数字 ID 升序，输入顺序不影响结果", () => {
    const same = row(2, 1, 9, 1);
    const rows = [{ ...same, replyId: "9007199254740993" }, row(1, 1, 9, 2), row(10, 1, 9, 1), same];
    const opts = { ...defaults, declaredTotal: 4 };
    const a = rankReplies(rows, opts);
    expect(a.replies.map(x => x.replyId)).toEqual(["2", "10", "9007199254740993"]);
    expect(rankReplies([...rows].reverse(), opts)).toEqual(a);
  });

  test("两组可以完全重叠，也可以完全分开", () => {
    const opts = { ...defaults, limit: 2, declaredTotal: 4 };
    const r = [row(1, 1, 3), row(2, 1, 2), row(3, 2, 1), row(4, 2, 0)];
    expect(rankReplies(r, opts).counts.merged).toBe(2);
    expect(rankReplies(r, { ...opts, authorId: "2" }).counts.merged).toBe(4);
  });

  test("已读全时楼主不足 N、无楼主、零赞和空榜均有效", () => {
    const a = rankReplies([row(1, 2, 0)], { ...defaults, declaredTotal: 1 });
    expect(a.authorComplete).toBe(true);
    expect(a.counts).toMatchObject({ all: 1, author: 0, merged: 1 });
    expect(rankReplies([], { ...defaults, declaredTotal: 0 }).warnings).toEqual([]);
    expect(rankReplies([], { ...defaults, declaredTotal: null }).allComplete).toBe(false);
  });

  test("不重复计入相同节点，冲突 ID 全部隔离", () => {
    const same = rankReplies([...sample, sample[1]], defaults);
    expect(same.counts.unique).toBe(5);
    expect(same.warnings).toEqual([]);
    for (const field of [{ likeCount: 9 }, { authorId: "9" }, { content: "修订" }, { images: ["x"] },
      { quote: { content: "更正" } }, { postedAt: sample[3].postedAt }]) {
      const r = rankReplies([...sample, { ...sample[1], ...field }, sample[1]], defaults);
      expect(r.replies.some(x => x.replyId === "2")).toBe(false);
      expect(r.warnings[0]).toContain("冲突");
      expect(r.allComplete).toBe(false);
    }
  });

  test("未知点赞、错误身份、晚于快照的回复不进排名", () => {
    const r = rankReplies([null, { ...sample[0], likeCount: NaN }, { ...sample[1], authorId: "" },
      { ...sample[2], postedAt: "2025-01-02T12:00:00Z" }, sample[3]], defaults);
    expect(r.counts.unique).toBe(1);
    expect(r.allComplete || r.authorComplete).toBe(false);
  });

  test("全楼边界已确认时，楼主榜仍可能和尾项同赞", () => {
    const a = rankReplies(sample, { ...defaults, declaredTotal: 99 });
    expect(a.allComplete).toBe(true);
    expect(a.authorComplete).toBe(false);
    expect(a.boundary).toEqual({ all: 10, author: 7, lowestVisible: 7 });
    const b = rankReplies([...sample, row(6, 2, 0)], { ...defaults, declaredTotal: 99 });
    expect(b.allComplete && b.authorComplete).toBe(true);
    expect(rankReplies(sample.slice(0, 3), defaults).allComplete).toBe(false);
  });

  test("原生乱序前缀、分页未读全或总数异常均不得报完整", () => {
    const options = { ...defaults, limit: 1 };
    expect(rankReplies([sample[1], sample[0], sample[4]], options).allComplete).toBe(false);
    expect(rankReplies(sample.slice(0, 3), { ...options, source: "pages" }).allComplete).toBe(false);
    expect(rankReplies(sample, { ...options, declaredTotal: 3 }).allComplete).toBe(false);
  });
});
