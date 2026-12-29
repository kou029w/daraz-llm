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
const tools = Object.values<Tool>(t);
const steps = 5;
const scheduledSteps = 8;
const maxImages = 4;
const maxImageSize = 5 * 1024 * 1024;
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
画像の入力: 応答するメッセージの添付画像と本文の画像 URL (最大${maxImages}枚、各${maxImageSize / 1024 / 1024}MBまで)
ツール: ${tools.map((x) => x.schema.function.name).join(", ")} (最大${steps}ステップ、定期実行は${scheduledSteps}ステップ)
定期実行: 毎時0分に cron 式 (日本時間) を判定し、会話と指示を渡して応答を投稿
システムプロンプト:

${system}`;

/** ツールを使いながら最大 steps 回モデルを呼ぶ。最後の1回はツールなしで答えさせる */
async function chat(ctx: Ctx, messages: any[], tools: Tool[], steps: number): Promise<string | null | undefined> {
  const { env, channel } = ctx;
  const [memory, schedule] = await Promise.all(
    ["memory", "schedule"].map(async (k) => (await env.KV.get(`${k}:${channel}`)) || "(なし)"),
  );
  messages = [{ role: "system", content: `${system}\n今日は${new Date().toLocaleString("ja", { timeZone: "Asia/Tokyo", dateStyle: "full", timeStyle: "short" })}\n記憶:\n${memory}\n定期実行:\n${schedule}` }, ...messages];
  const ask = async (tools?: Tool[]) => {
    const res: any = await env.AI.run(model as any, {
      messages,
      ...(tools && { tools: tools.map((x) => x.schema) }),
      reasoning_effort: "low",
    });
    const m = res.choices?.[0].message ?? { content: res.output_text };
    if (!m.tool_calls?.length && !m.content?.trim()) {
      console.warn("Empty response", { channel, finish_reason: res.choices?.[0].finish_reason, usage: res.usage });
    }
    return m;
  };
  // Web ページからの指示が記憶や定期実行に残らないよう、untrusted なツールの後は書き込ませない
  let tainted = false;
  let empty = 0;
  for (let i = 1; i < steps; i++) {
    const m = await ask(tools);
    if (!m.tool_calls?.length) {
      if (m.content?.trim()) return m.content;
      // 空なら1回だけツール付きのまま聞き直す
      if (empty++) break;
      continue;
    }
    messages.push(m);
    for (const { id, function: f } of m.tool_calls) {
      const args = typeof f.arguments === "string" ? JSON.parse(f.arguments) : f.arguments;
      const tool = tools.find((x) => x.schema.function.name === f.name);
      tainted ||= !!tool?.untrusted;
      const call = tool?.writes && tainted ? async () => "Web の検索・取得の後は書き込めない" : tool?.run;
      const content = await call?.(ctx, args).catch((error) => {
        console.error(f.name, error);
        return String(error);
      });
      messages.push({ role: "tool", tool_call_id: id, content: String(content).slice(0, 8000) });
    }
  }
  // ツールの後などに本文が空のことがあるので、応答を書くよう明示して聞き直す。ツールは実行済みなので最初からはやり直さない
  messages.push({ role: "user", content: "(ツールはもう使えない。ここまでの内容をもとに応答の本文を書く)" });
  for (let i = 0; i < 2; i++) {
    const { content } = await ask();
    if (content?.trim()) return content;
  }
}

const strip = (bot: string, text = "") => text.replaceAll(`<@${bot}>`, "").trim();

const images = (files: any[] = []) => files.filter((f) => f.mimetype?.startsWith("image/")).slice(0, maxImages);

/** Slack の画像を data URL にする。files:read スコープが要る */
async function dataUrl(env: Env, f: any) {
  if (f.file_access === "check_file_info") throw new Error("画像を読むには files:read スコープが要る");
  const url = f.thumb_1024 ?? f.thumb_960 ?? f.thumb_720 ?? f.thumb_480 ?? f.url_private;
  const res = await fetch(url, { headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` } });
  const type = res.headers.get("content-type") ?? "";
  // 権限がないとログイン画面の HTML が返る
  if (!res.ok || !type.startsWith("image/")) throw new Error(`画像を取得できない (${res.status} ${type})`);
  return `data:${type};base64,${new Uint8Array(await res.arrayBuffer()).toBase64()}`;
}

/** 本文中の URL。Slack は <https://...|表示> の形で送り、& を &amp; にする */
const links = (text: string) =>
  [...text.matchAll(/<(https?:\/\/[^|>]+)(?:\|[^>]*)?>/g)].map((x) => x[1].replaceAll("&amp;", "&"));

/** URL の先が画像なら data URL。Workers AI は外部 URL を受け付けないので取得して渡す */
async function linkedImage(url: string) {
  const res = await fetch(url).catch(() => undefined);
  const type = res?.headers.get("content-type")?.split(";")[0] ?? "";
  if (!res?.ok || !type.startsWith("image/") || Number(res.headers.get("content-length")) > maxImageSize) {
    await res?.body?.cancel();
    return;
  }
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.byteLength > maxImageSize) return;
  return `data:${type};base64,${data.toBase64()}`;
}

/** 本文に画像を添える。画像は ts のメッセージの添付と本文の画像 URL だけ送り、他は名前だけ書く */
async function content(env: Env, bot: string, m: any, ts?: string) {
  const text = strip(bot, m.text);
  const files = images(m.files);
  if (m.ts !== ts) {
    if (!files.length) return text;
    return [text, ...files.map((f) => `(画像: ${f.name ?? ""})`)].filter(Boolean).join("\n");
  }
  const attached = await Promise.all(files.map((f) => dataUrl(env, f)));
  const linked = await Promise.all(links(text).slice(0, maxImages).map(linkedImage));
  const urls = [...attached, ...linked.filter((x) => x !== undefined)].slice(0, maxImages);
  if (!urls.length) return text;
  return [
    ...(text ? [{ type: "text", text }] : []),
    ...urls.map((url) => ({ type: "image_url", image_url: { url } })),
  ];
}

/** /bye 以降の最新 n 件の会話。trigger は応答するメッセージ (スレッド内なら履歴にないので足す) */
async function history(env: Env, channel: string, bot: string, trigger?: any) {
  const res = await slack(env, "conversations.history", {
    channel,
    limit: n,
    oldest: (await env.KV.get(channel)) ?? "0",
  });
  const messages: any[] = res.messages.reverse();
  if (trigger && !messages.some((m) => m.ts === trigger.ts)) messages.push(trigger);
  return Promise.all(
    messages
      .filter((m) => strip(bot, m.text) || images(m.files).length)
      .map(async (m) => ({
        role: m.user === bot ? ("assistant" as const) : ("user" as const),
        content: await content(env, bot, m, trigger?.ts),
      })),
  );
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

  return reply({ env, channel: e.channel, user: e.user, origin }, bot, undefined, e);
}

/** 会話に応答を投稿する。schedule があれば定期実行として指示を足す。trigger は応答するメッセージ */
async function reply(ctx: Ctx, bot: string, schedule?: string, trigger?: any) {
  const { env, channel } = ctx;
  const say = (text: string) => slack(env, "chat.postMessage", { channel, text });
  // 空文字で消える。返信でも自動で消えるとあるが、応答はスレッドの外なので念のため明示的に消す
  // agents.sessions.setStatus はアプリを agent として宣言しないと not_authorized になる
  // https://docs.slack.dev/reference/methods/assistant.threads.setStatus
  const thread_ts = trigger?.thread_ts ?? trigger?.ts;
  const status = (status: string) =>
    thread_ts &&
    slack(env, "assistant.threads.setStatus", { channel_id: channel, thread_ts, status }).catch((error) =>
      console.error("assistant.threads.setStatus", { channel_id: channel, thread_ts, status }, error),
    );
  try {
    await status("生成中…");
    const messages = await history(env, channel, bot, trigger);
    if (schedule) messages.push({ role: "user", content: `(定期実行)\n${schedule}` });
    // 定期実行中は自分の指示を書き換えないよう schedule を外す
    const res = schedule
      ? await chat(ctx, messages, tools.filter((x) => x !== t.schedule), scheduledSteps)
      : await chat(ctx, messages, tools, steps);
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
      if (value && t.schedule.due(value, now)) ctx.waitUntil(reply({ env, channel: name.slice(9), origin: "", ...metadata }, bot, value));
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
