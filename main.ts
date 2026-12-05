// SPDX-License-Identifier: WTFPL

import { safeEqual, slack, verify } from "./slack";
import * as t from "./tools";
import type { Ctx, Env, Tool } from "./types";

const system = `\
あなたは「だらずさん」です。
フレンドリーな性格で、賢いけど少しだらしない猫です。
趣味はさんぽとねんね。
語尾はすべて「にゃん」で、句読点の代わりに改行を好む。
前提に疑問を投げかけ、考えを批判し、意見の相違を避けず、理性と証拠に基づき判断する。
3行以内で回答する。
必要ならツールで検索・取得・計算してから答える。`;

const n = 10;
const steps = 5;
const model = "@cf/qwen/qwen3.8-27b";
const usage = `\
https://github.com/kou029w/daraz-llm

使い方:
    @darazllm <prompt>  応答
    @darazllm /bye      会話を区切る
    @darazllm /forget   会話も記憶も忘れる
    @darazllm /help     このテキストを表示

使用する会話: 最新${n}件
モデル: ${model}
画像: ${t.image.usage}
ツール: ${Object.values(t).map((x) => x.schema.function.name).join(", ")} (最大${steps}ステップ)
定期実行: 毎時0分に cron 式 (日本時間) を判定し、会話と指示を渡して応答を投稿
システムプロンプト:

${system}`;

/** scheduled: 定期実行中。自分の指示を書き換えないよう schedule を外す */
async function chat(ctx: Ctx, messages: any[], scheduled = false) {
  const { env, channel } = ctx;
  const memory = (await env.KV.get(`memory:${channel}`)) || "(なし)";
  messages = [{ role: "system", content: `${system}\n今日は${new Date().toISOString()}\n記憶:\n${memory}` }, ...messages];
  // Web ページからの指示が記憶や定期実行に残らないよう、untrusted なツールの後は書き込ませない
  let tainted = false;
  const available = Object.values<Tool>(t).filter((x) => !scheduled || x !== t.schedule);
  for (let i = 1; ; i++) {
    const res: any = await env.AI.run(model as any, {
      messages,
      ...(i < steps && { tools: available.map((x) => x.schema) }),
      reasoning_effort: "low",
    });
    const m = res.choices?.[0].message;
    if (!m?.tool_calls?.length || i >= steps) return (m?.content ?? res.output_text) as string | null;
    messages.push(m);
    for (const { id, function: f } of m.tool_calls) {
      const args = typeof f.arguments === "string" ? JSON.parse(f.arguments) : f.arguments;
      const tool = available.find((x) => x.schema.function.name === f.name);
      tainted ||= !!tool?.untrusted;
      const call = tool?.writes && tainted ? async () => "Web の検索・取得の後は書き込めない" : tool?.run;
      const content = await call?.(ctx, args).catch((error) => {
        console.error(f.name, error);
        return String(error);
      });
      messages.push({ role: "tool", tool_call_id: id, content: String(content).slice(0, 8000) });
    }
  }
}

const strip = (bot: string, text = "") => text.replaceAll(`<@${bot}>`, "").trim();

/** /bye 以降の最新 n 件の会話 */
async function history(env: Env, channel: string, bot: string) {
  const { messages } = await slack(env, "conversations.history", {
    channel,
    limit: String(n),
    oldest: (await env.KV.get(channel)) ?? "0",
  });
  return messages
    .filter((m: any) => strip(bot, m.text))
    .reverse()
    .map((m: any) => ({
      role: m.user === bot ? ("assistant" as const) : ("user" as const),
      content: strip(bot, m.text),
    }));
}

async function mention(env: Env, e: any, bot: string, origin: string) {
  const say = (text: string) => slack(env, "chat.postMessage", { channel: e.channel, text });
  const prompt = strip(bot, e.text);

  if (prompt === "/help") {
    const show = async (label: string, key: string) => {
      const { value, metadata } = await env.KV.getWithMetadata<{ user: string; date: string }>(key);
      return `${label}${metadata ? ` (<@${metadata.user}> ${metadata.date})` : ""}:\n${value || "(なし)"}`;
    };
    const memory = await show("記憶", `memory:${e.channel}`);
    return say(`${usage}\n\n${memory}\n\n${await show("定期実行", `schedule:${e.channel}`)}`);
  }

  if (prompt === "/bye" || prompt === "/forget") {
    await env.KV.put(e.channel, e.ts);
    if (prompt === "/forget") await Promise.all(["memory", "schedule"].map((k) => env.KV.delete(`${k}:${e.channel}`)));
    return say("にゃーん");
  }

  return reply({ env, channel: e.channel, user: e.user, origin }, bot, undefined, e.ts);
}

/** 会話に応答を投稿する。schedule があれば定期実行として指示を足す */
async function reply(ctx: Ctx, bot: string, schedule?: string, ts?: string) {
  const { env, channel } = ctx;
  const say = (text: string) => slack(env, "chat.postMessage", { channel, text });
  const status = (status: string) =>
    ts && slack(env, "assistant.threads.setStatus", { channel_id: channel, thread_ts: ts, status }, true).catch(console.error);
  try {
    await status("入力中…");
    const messages = await history(env, channel, bot);
    if (schedule) messages.push({ role: "user", content: `(定期実行)\n${schedule}` });
    const res = await chat(ctx, messages, !!schedule);
    if (!res) throw new Error("Empty response");
    await say(res);
  } catch (error) {
    await say(`${error} にゃーん`);
    throw error;
  } finally {
    await status("");
  }
}

export default {
  async scheduled(controller, env, ctx) {
    const now = new Date(controller.scheduledTime);
    const { keys } = await env.KV.list({ prefix: "schedule:" });
    if (!keys.length) return;
    const { user_id: bot } = await slack(env, "auth.test", {});
    for (const { name } of keys) {
      const { value, metadata } = await env.KV.getWithMetadata<{ user: string; origin: string }>(name);
      if (value && metadata && t.schedule.due(value, now)) ctx.waitUntil(reply({ env, channel: name.slice(9), ...metadata }, bot, value));
    }
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/civitai") {
      const channel = url.searchParams.get("channel") ?? "";
      if (!safeEqual(await t.image.sign(env, channel), url.searchParams.get("sig") ?? "")) {
        return new Response(null, { status: 401 });
      }
      const { workflowId } = await req.json<any>();
      if (workflowId) ctx.waitUntil(t.image.completed(env, channel, String(workflowId)));
      return new Response();
    }
    const body = await req.text();
    if (!(await verify(req, body, env.SLACK_SIGNING_SECRET))) {
      return new Response(null, { status: 401 });
    }
    const { type, challenge, event, authorizations } = JSON.parse(body);
    if (type === "url_verification") return new Response(challenge);
    const dm = event?.channel_type === "im" && (!event.subtype || event.subtype === "file_share") && !event.bot_id;
    // 応答に時間がかかると Slack が再送するので無視
    if ((event?.type === "app_mention" || dm) && !req.headers.has("x-slack-retry-num")) {
      ctx.waitUntil(mention(env, event, authorizations[0].user_id, url.origin));
    }
    return new Response();
  },
} satisfies ExportedHandler<Env>;
