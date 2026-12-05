// SPDX-License-Identifier: WTFPL

import variant from "@jitl/quickjs-wasmfile-release-sync";
import wasmModule from "./node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import { type Ctx, completed, generate, image, sign } from "./image";
import { safeEqual, slack, verify } from "./slack";

export type Env = {
  /** https://api.slack.com/apps → Basic Information ページにある Signing Secret */
  SLACK_SIGNING_SECRET: string;
  /** https://api.slack.com/apps → OAuth & Permissions ページにある `xoxb-` から始まるボットトークン */
  SLACK_BOT_TOKEN: string;
  /** https://civitai.com/user/account → API Keys で作成した API キー */
  CIVITAI_API_TOKEN: string;
  /** /bye した時刻・記憶・定期実行をチャンネルごとに記録 */
  KV: KVNamespace;
  AI: Ai;
};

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
画像: KiwiMix-XL V3 (\`${image.model}\`)
    ${image.width}x${image.height} ${image.scheduler} ${image.steps}steps CFG${image.cfgScale} ClipSkip${image.clipSkip}
    固定プロンプト: ${image.prompt}
    ネガティブ: ${image.negativePrompt}
ツール: search, fetch, weather, js, image, memory, schedule (最大${steps}ステップ)
定期実行: 毎時0分に cron 式 (日本時間) を判定し、会話と指示を渡して応答を投稿
システムプロンプト:

${system}`;

const tool = (name: string, description: string, arg: string) => ({
  type: "function",
  function: {
    name,
    description,
    parameters: { type: "object", properties: { [arg]: { type: "string" } }, required: [arg] },
  },
});

const tools = [
  tool("search", "Web を検索して URL とタイトルの一覧を得る", "query"),
  tool("fetch", "URL のページ本文をテキストで得る", "url"),
  tool("weather", "気象庁の天気予報 (3日詳細・週間) を得る。area は府県予報区の名前 (例: 鳥取, 東京, 宗谷)", "area"),
  tool("js", "JavaScript を実行し最後の式の値を得る。ネットワーク不可", "code"),
  tool("memory", "記憶を全文で上書きする。1000字まで", "content"),
  tool(
    "schedule",
    "このチャンネルの定期実行を全文で上書きする。1行目に cron 式 (日本時間。分 時 日 月 曜日。分は無視し毎時0分に判定)、2行目以降に実行時の指示を書く。1000字まで。空で解除。例: 1行目「0 9 * * 1」2行目「今週のニュースを検索して要点をまとめ、内容に合う場面の画像も投稿する」",
    "content",
  ),
  tool(
    "image",
    "だらずさんの画像を生成して投稿する。外見 (猫耳・尻尾・焦げ茶のぼさぼさ髪) は自動で付く。prompt には場面を英語の Danbooru タグでカンマ区切りで書く: いつ (時間帯・季節・天気)、どこで (場所・背景)、何をしているか (動作・表情・服装・持ち物・構図)。例: night, winter, snowing, kotatsu, sleeping, pajamas, holding mug, from above",
    "prompt",
  ),
];

/** cron 式の1項目 (*, n, a-b, 末尾に /step, カンマ区切り) */
const field = /^(\*|\d+(-\d+)?)(\/\d+)?(,(\*|\d+(-\d+)?)(\/\d+)?)*$/;

function matches(expr: string, value: number, min: number, max: number) {
  return expr.split(",").some((part) => {
    const [range, step = "1"] = part.split("/");
    const [a, b] = range === "*" ? [min, max] : range.split("-").map(Number);
    const end = b ?? (part.includes("/") ? max : a);
    return value >= a && value <= end && (value - a) % Number(step) === 0;
  });
}

/** 日本時間の date が cron 式に当たるか。分は見ない */
function due(cron: string, date: Date) {
  const [, hour, dom, month, dow] = cron.split(/\s+/);
  const jst = new Date(date.getTime() + 9 * 3_600_000);
  const d = matches(dom, jst.getUTCDate(), 1, 31);
  const w = matches(dow, jst.getUTCDay(), 0, 7) || (jst.getUTCDay() === 0 && matches(dow, 7, 0, 7));
  return (
    matches(hour, jst.getUTCHours(), 0, 23) &&
    matches(month, jst.getUTCMonth() + 1, 1, 12) &&
    // 日と曜日が両方指定されていればどちらかに当たればよい (cron の慣習)
    (dom.startsWith("*") || dow.startsWith("*") ? d && w : d || w)
  );
}

const text = (html: string) => html.replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]+>/g, " ").replace(/\s+/g, " ");

const run: Record<string, (ctx: Ctx, arg: string) => Promise<string>> = {
  schedule: async ({ env, channel, user, origin }, content) => {
    content = content.trim().slice(0, 1000);
    if (!content) {
      await env.KV.delete(`schedule:${channel}`);
      return "定期実行を解除した";
    }
    const cron = content.split("\n")[0].trim().split(/\s+/);
    if (cron.length !== 5 || !cron.every((f) => field.test(f)) || !content.includes("\n")) {
      return "1行目に cron 式 (5項目)、2行目以降に指示を書く";
    }
    await env.KV.put(`schedule:${channel}`, content, { metadata: { user, date: Date(), origin } });
    return "定期実行を設定した";
  },
  memory: async ({ env, channel, user }, content) => {
    await env.KV.put(`memory:${channel}`, content.trim().slice(0, 1000), { metadata: { user, date: Date() } });
    return "記憶した";
  },
  image: async (ctx, prompt) => {
    const params = await generate(ctx, prompt.trim());
    return `画像の生成を依頼した。完成したら自動で投稿される。生成パラメータ: ${JSON.stringify(params)}`;
  },
  search: async ({ env }, query) => (await env.AI.websearch({ gatewayId: "default", query, limit: 5 })).text(),
  fetch: async (_, url) => text(await (await fetch(url, { signal: AbortSignal.timeout(5_000) })).text()),
  weather: async (_, area) => {
    const get = (path: string) => fetch(`https://www.jma.go.jp/bosai/${path}`, { signal: AbortSignal.timeout(5_000) });
    const { offices } = await (await get("common/const/area.json")).json<any>();
    const code = Object.keys(offices).find((k) => offices[k].name.includes(area.trim()));
    if (!code) return `該当なし。府県予報区: ${Object.values<any>(offices).map((o) => o.name).join(" ")}`;
    // 天気コードの表は予報ページの TELOPS にある: 100:["100.svg","500.svg","100","\u6674","CLEAR"]
    const telops = Object.fromEntries(
      [...(await (await get("forecast/")).text()).matchAll(/(\d{3}):\["[^"]*","[^"]*","\d+","([^"]*)"/g)].map(
        ([, c, t]) => [c, JSON.parse(`"${t}"`)],
      ),
    );
    const forecast = await (await get(`forecast/data/forecast/${code}.json`)).json();
    return JSON.stringify(forecast, (k, v) => (k === "weatherCodes" ? v.map((c: string) => telops[c] ?? c) : v));
  },
  js: async (_, code) => {
    let i = 0;
    const qjs = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmModule }));
    // Workers では実行中に時計が進まないので割り込み回数で打ち切る
    try {
      return JSON.stringify(qjs.evalCode(code, { shouldInterrupt: () => ++i > 100, memoryLimitBytes: 1 << 22 }));
    } catch (error) {
      return JSON.stringify(error);
    }
  },
};

/** scheduled: 定期実行中。定期実行が自分の指示を書き換えないよう schedule を外す */
async function chat(ctx: Ctx, messages: any[], scheduled = false) {
  const { env, channel } = ctx;
  const memory = (await env.KV.get(`memory:${channel}`)) || "(なし)";
  messages = [{ role: "system", content: `${system}\n今日は${new Date().toISOString()}\n記憶:\n${memory}` }, ...messages];
  const available = scheduled ? tools.filter((t) => t.function.name !== "schedule") : tools;
  // Web ページからの指示が記憶や定期実行に残らないよう、search/fetch の後は書き込ませない
  let tainted = false;
  for (let i = 1; ; i++) {
    const res: any = await env.AI.run(model as any, {
      messages,
      ...(i < steps && { tools: available }),
      reasoning_effort: "low",
    });
    const m = res.choices?.[0].message;
    if (!m?.tool_calls?.length || i >= steps) return (m?.content ?? res.output_text) as string | null;
    messages.push(m);
    for (const { id, function: f } of m.tool_calls) {
      const args = typeof f.arguments === "string" ? JSON.parse(f.arguments) : f.arguments;
      tainted ||= f.name === "search" || f.name === "fetch";
      const call =
        scheduled && f.name === "schedule"
          ? async () => "定期実行中は定期実行を変更できない"
          : tainted && (f.name === "memory" || f.name === "schedule")
            ? async () => "search/fetch の後は記憶・定期実行を変更できない"
            : run[f.name];
      const content = await call?.(ctx, String(Object.values(args)[0] ?? "")).catch((error) => {
        console.error(f.name, error);
        return String(error);
      });
      messages.push({ role: "tool", tool_call_id: id, content: String(content).slice(0, 8_000) });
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
    if (prompt === "/forget") {
      await env.KV.delete(`memory:${e.channel}`);
      await env.KV.delete(`schedule:${e.channel}`);
    }
    return say("にゃーん");
  }

  try {
    const res = await chat({ env, channel: e.channel, user: e.user, origin }, await history(env, e.channel, bot));
    if (!res) throw new Error("Empty response");
    await say(res);
  } catch (error) {
    await say(`${error} にゃーん`);
    throw error;
  }
}

/** 定期実行: 会話に指示を足して応答を投稿する */
async function tick(env: Env, channel: string, bot: string, content: string, meta: { user: string; origin: string }) {
  const say = (text: string) => slack(env, "chat.postMessage", { channel, text });
  try {
    const [cron, ...task] = content.split("\n");
    const messages = await history(env, channel, bot);
    messages.push({ role: "user", content: `(定期実行 ${cron.trim()} の指示)\n${task.join("\n").trim()}` });
    const res = await chat({ env, channel, user: meta.user, origin: meta.origin }, messages, true);
    if (res) await say(res);
  } catch (error) {
    await say(`${error} にゃーん`);
    throw error;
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
      if (!value || !metadata || !due(value.split("\n")[0].trim(), now)) continue;
      ctx.waitUntil(tick(env, name.slice("schedule:".length), bot, value, metadata));
    }
  },
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/civitai") {
      const channel = url.searchParams.get("channel") ?? "";
      if (!safeEqual(await sign(env, channel), url.searchParams.get("sig") ?? "")) {
        return new Response(null, { status: 401 });
      }
      const { workflowId } = await req.json<any>();
      if (workflowId) ctx.waitUntil(completed(env, channel, String(workflowId)));
      return new Response();
    }
    const body = await req.text();
    if (!(await verify(req, body, env.SLACK_SIGNING_SECRET))) {
      return new Response(null, { status: 401 });
    }
    const { type, challenge, event, authorizations } = JSON.parse(body);
    if (type === "url_verification") return new Response(challenge);
    const dm = event?.channel_type === "im" && !event.subtype && !event.bot_id;
    // 応答に時間がかかると Slack が再送するので無視
    if ((event?.type === "app_mention" || dm) && !req.headers.has("x-slack-retry-num")) {
      ctx.waitUntil(mention(env, event, authorizations[0].user_id, url.origin));
    }
    return new Response();
  },
} satisfies ExportedHandler<Env>;
