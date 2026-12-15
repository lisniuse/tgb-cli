import { InvalidArgumentError, type Command } from "commander";
import { fetchTopicLikes } from "../api/topicLikes.ts";
import { getUserPosts } from "../api/user.ts";
import { TgbError } from "../http.ts";
import { heading, info, printJson, warn } from "../utils/output.ts";
import { formatTime } from "../utils/text.ts";

function positiveInt(value: string): number {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new InvalidArgumentError("请输入正整数");
  }
  return Number(value);
}

function display(result: Awaited<ReturnType<typeof fetchTopicLikes>>) {
  const { article, counts, source } = result;
  heading(article.title);
  info(`${article.author} · ${formatTime(article.publishedAt)} · ${article.url}`);
  info(article.content);
  info(`\n${source === "native" ? "原生点赞榜" : "全楼分页核对"} · 全楼 ${counts.all} · 楼主 ${counts.author} · 重合 ${counts.overlap} · 合并 ${counts.merged}`);
  for (const message of result.warnings) warn(message);
  for (const r of result.replies) {
    info(`\n[全楼 ${r.rankAll ?? "-"} / 楼主 ${r.rankAuthor ?? "-"}] ${r.author}${r.isAuthor ? "（楼主）" : ""} · ${formatTime(r.postedAt)} · 赞 ${r.likeCount}`);
    if (r.quote?.content) info(`引用：${r.quote.content}`);
    info(r.content);
  }
}

export function registerTopicLikes(program: Command) {
  program.command("topic-likes <target>")
    .description("读取主题帖正文和原生点赞榜，合并全楼与楼主两组高赞回复")
    .option("-n, --limit <n>", "每组条数", positiveInt, 20)
    .option("--recent <count>", "按博客首页顺序处理最近主帖，此时 target 为用户 ID 或博客链接", positiveInt)
    .option("--fallback-pages <n>", "榜单不完整时，允许独立核对的每帖总页数上限", positiveInt, 0)
    .option("--strict", "任一榜单不完整时输出结果并返回状态码 2")
    .option("--json", "单帖输出对象，--recent 输出数组")
    .action(async (target: string, opts) => {
      let expectedAuthor: string | undefined;
      let ids = [target];
      if (opts.recent) {
        expectedAuthor = target.match(/^(?:https?:\/\/(?:www\.)?tgb\.cn\/blog\/)?([1-9]\d*)\/?$/i)?.[1];
        if (!expectedAuthor || opts.recent > 30) throw new TgbError("--recent 需要博客链接或用户 ID，数量为 1 至 30");
        const posts = await getUserPosts(expectedAuthor);
        ids = posts.slice(0, opts.recent).map(post => post.newTopicId);
        if (ids.length < opts.recent) throw new TgbError("博客首页可识别的主帖少于请求数量");
      }

      const results = [];
      for (const key of ids) {
        const result = await fetchTopicLikes(key, {
          expectedAuthor, limit: opts.limit, fallbackPages: opts.fallbackPages,
        });
        if (opts.strict && (!result.allComplete || !result.authorComplete)) process.exitCode = 2;
        if (!opts.json) display(result);
        results.push(result);
      }
      if (opts.json) printJson(opts.recent ? results : results[0]);
    });
}
