import { describe, expect, spyOn, test } from "bun:test";
import { createProgram } from "../src/cli.ts";
import { http } from "../src/http.ts";
import { fetchTopicLikes } from "../src/api/topicLikes.ts";

const key = "demoArticle";
const firstStamp = Date.parse("2025-04-02T01:02:00Z");

function page(n = 1, total = 2, pages = 2) {
  const user = n === 1 ? 2 : 1;
  return `<div class="article-content">
    <h1 id="stockTitle">合成主题</h1>
    <div class="article-data"><span class="data-userid"><a data-user-id="1">甲</a></span>
      2025-04-02 08:00 评论 ${total}</div>
    <div id="first"><div id="topic-read-body">第一段<br/>第二段<img src="/a.png"></div>广告</div>
    </div>
    <div id="usefulNav" data-topic-id="88" data-new-topic-id="${key}">点赞榜</div>
    <div class="pc_fpag">共 ${n} /${pages}页</div>
    <div class="comment-data user_${user}">
      <a class="user-name" data-user-id="${user}">同名</a>
      <span class="pcyclspan">2025-04-02 09:0${n}</span>
      <div class="comment-data-text" id="reply${n}">消息${n}</div>
      <div class="comment-data-quote"><a data-user-id="3">丙</a><p class="data-quote-text">引用</p></div>
      <div class="comment-data-button"><span class="left">第${n}楼</span><a onclick="AddUseful()" data-reply-id="${n}" data-useful-num="${n}">赞</a></div>
    </div>`;
}

const example = {
  topicID: 88, newTopicID: key, userID: 2, replyID: 1, userName: "甲", body: "原句<br>下一句",
  quoteContent: "引用", quoteID: 33, quoteUserID: 1, usefulNum: 12, postDate: firstStamp, userIP: "redacted",
};

// No login, user configuration, network or third-party records in tests.
function fake(dto: unknown, pages = [page(), page(2)]) {
  const calls: string[] = [];
  const client = {
    async throttle() {},
    async getText(path: string) {
      calls.push(path);
      return pages.shift() ?? "";
    },
    async requestJson<T>(path: string) {
      calls.push(path);
      return { status: true, dto } as T;
    },
  };
  return { client, calls };
}

describe("主题正文与原生点赞榜", () => {
  test("只请求文章和榜单，提取正文、图片和引用，避免导出无关账号字段", async () => {
    const { client, calls } = fake([example, { ...example, replyID: 2, userID: "1", usefulNum: "0" }]);
    const r = await fetchTopicLikes("https://www.tgb.cn/a/demoArticle-2?type=X", { fallbackPages: 3 }, client);
    expect(calls).toEqual(["https://www.tgb.cn/a/demoArticle", "/topic/getUsefulList?topicID=88&topicUserID=1"]);
    expect(r.article).toMatchObject({
      topicId: "88", title: "合成主题", authorId: "1", publishedAt: "2025-04-02T00:00:00.000Z",
      content: "第一段\n第二段[图片]", images: ["https://www.tgb.cn/a.png"],
    });
    expect(r.limit).toBe(20);
    expect(r.source).toBe("native");
    expect(r.replies[0]).toMatchObject({
      content: "原句\n下一句", isAuthor: false, quote: { replyId: "33", authorId: "1", content: "引用" },
    });
    expect(r.replies[1]).toMatchObject({ isAuthor: true, rankAuthor: 1, likeCount: 0 });
    expect(JSON.stringify(r)).not.toContain("redacted");
  });

  test("未启用补核或页数超限时只报告可见结果", async () => {
    for (const fallbackPages of [0, 1]) {
      const { client, calls } = fake([example]);
      const r = await fetchTopicLikes(key, { fallbackPages }, client);
      expect(r.allComplete || r.authorComplete).toBe(false);
      expect(calls).toHaveLength(2);
      expect(r.source).toBe("native");
    }
  });

  test("独立使用普通页重新排名，不混入原生榜赞数", async () => {
    const { client, calls } = fake([example]);
    const r = await fetchTopicLikes(key, { fallbackPages: 2 }, client);
    expect(calls.at(-1)).toBe("https://www.tgb.cn/a/demoArticle-2?type=Z");
    expect(r.native.counts.visible).toBe(1);
    expect(r.native.authorComplete).toBe(false);
    expect(r.source).toBe("pages");
    expect(r.pageAudit?.missingFloorRanges).toEqual([]);
    expect(r.allComplete && r.authorComplete).toBe(true);
    expect(r.replies.map(x => x.likeCount)).toEqual([2, 1]);
    expect(r.replies[0].quote).toEqual({ authorId: "3", content: "引用" });
  });

  test("分页漏楼、缺赞或榜单数据跨帖都标为不完整", async () => {
    for (const pages of [[page(1, 3), page(2, 3)], [page(), page(2).replace('data-useful-num="2"', "")]]) {
      const r = await fetchTopicLikes(key, { fallbackPages: 2 }, fake([], pages).client);
      expect(r.allComplete || r.authorComplete).toBe(false);
    }
    for (const edit of [{ topicID: 99 }, { newTopicID: "other" }, { usefulNum: null }, { userID: 0 }, { postDate: -1 }]) {
      const r = await fetchTopicLikes(key, {}, fake([{ ...example, ...edit }]).client);
      expect(r.counts.merged).toBe(0);
      expect(r.allComplete).toBe(false);
    }
  });

  test("跳回首页、正文变更、权限不足和响应异常不产生伪空榜", async () => {
    for (const pages of [[page(), page()], [page(), page(2).replace("第一段", "修订")],
      ["请登录"], [page().replace("第二段", "登录可查看全文")]]) {
      await expect(fetchTopicLikes(key, { fallbackPages: 2 }, fake([], pages).client)).rejects.toThrow();
    }
    await expect(fetchTopicLikes(key, {}, fake(null).client)).rejects.toThrow("响应格式");
    await expect(fetchTopicLikes(key, { expectedAuthor: "3" }, fake([]).client)).rejects.toThrow("指定博客");
  });

  test("拒绝任意站点、非规范 ID 和非法数量，不发起网络请求", async () => {
    const { client, calls } = fake([]);
    for (const input of ["https://example.org/a/demoArticle", "../other", "12345", ""]) {
      await expect(fetchTopicLikes(input, {}, client)).rejects.toThrow();
    }
    await expect(fetchTopicLikes(key, { limit: -1 }, client)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  test("楼层缺口只标识范围，不能借此推断不可见的内容", async () => {
    const pages = [page(1, 4), page(2, 5).replace("第2楼", "第4楼")];
    const r = await fetchTopicLikes(key, { fallbackPages: 2 }, fake([], pages).client);
    expect(r.pageAudit).toEqual({
      initialTotal: 4, finalTotal: 5, lastVisibleFloor: 4, missingFloorRanges: [[2, 3], [5, 5]],
    });
    expect(r.allComplete || r.authorComplete).toBe(false);
  });

  test("分页计数恰好相等时仍要检查跳号和总数变化", async () => {
    for (const pages of [
      [page(), page(2).replace("第2楼", "第3楼")],
      [page(1, 1), page(2, 2)],
    ]) {
      const r = await fetchTopicLikes(key, { fallbackPages: 2 }, fake([], pages).client);
      expect(r.declaredTotal).toBe(r.counts.unique);
      expect(r.allComplete || r.authorComplete).toBe(false);
      expect(r.warnings.join()).toContain("pageAudit");
    }
  });

  test("原生榜包含所有回复时无需回退；冲突的楼主身份中断读取", async () => {
    const none = await fetchTopicLikes(key, {}, fake([], [page(1, 0, 1)]).client);
    expect(none.allComplete && none.authorComplete).toBe(true);
    const mismatch = page().replace('data-user-id="1"', 'data-user-id="1" href="/blog/2"');
    await expect(fetchTopicLikes(key, {}, fake([], [mismatch]).client)).rejects.toThrow("楼主身份冲突");
  });

  test("最近主帖命令按博客顺序返回去重后的 JSON，严格模式报告短榜", async () => {
    const home = ["demoA", "demoB", "demoA"].map(id =>
      `<div class="article_tittle"><a href="/a/${id}">${id}</a></div>`).join("");
    const get = spyOn(http, "getText").mockImplementation(async path =>
      path.includes("/blog/") ? home : page().replace(key, path.split("/").pop()!));
    const json = spyOn(http, "requestJson").mockResolvedValue({ status: true, dto: [] });
    const throttle = spyOn(http, "throttle").mockResolvedValue(undefined);
    const log = spyOn(console, "log").mockImplementation(() => {});
    const previous = process.exitCode;
    try {
      const args = ["topic-likes", "1", "--recent", "2", "--json", "--strict"];
      await createProgram().parseAsync(args, { from: "user" });
      expect(log).toHaveBeenCalledTimes(1);
      const results = JSON.parse(String(log.mock.calls[0][0]));
      expect(results.map((x: { article: { newTopicId: string } }) => x.article.newTopicId)).toEqual(["demoA", "demoB"]);
      expect(process.exitCode).toBe(2);
      expect(get).toHaveBeenCalledTimes(3);
      expect(json).toHaveBeenCalledTimes(2);
    } finally {
      process.exitCode = previous ?? 0;
      log.mockRestore();
      throttle.mockRestore();
      json.mockRestore();
      get.mockRestore();
    }
  });
});
