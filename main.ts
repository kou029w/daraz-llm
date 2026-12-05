// SPDX-License-Identifier: WTFPL

import variant from "@jitl/quickjs-wasmfile-release-sync";
import wasmModule from "./node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";

type Env = {
  /** https://api.slack.com/apps → Basic Information ページにある Signing Secret */
  SLACK_SIGNING_SECRET: string;
  /** https://api.slack.com/apps → OAuth & Permissions ページにある `xoxb-` から始まるボットトークン */
  SLACK_BOT_TOKEN: string;
  /** /bye した時刻をチャンネルごとに記録 */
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
    @darazllm /bye      すべて忘れる
    @darazllm /help     このテキストを表示

使用する会話: 最新${n}件
モデル: ${model}
ツール: search, fetch, js (最大${steps}ステップ)
システムプロンプト:

${system}`;

const enc = new TextEncoder();

async function verify(req: Request, body: string, secret: string) {
  const ts = req.headers.get("x-slack-request-timestamp");
  const sig = req.headers.get("x-slack-signature")?.slice(3) ?? "";
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const hex = Uint8Array.from(sig.match(/../g) ?? [], (b) => parseInt(b, 16));
  return crypto.subtle.verify("HMAC", key, hex, enc.encode(`v0:${ts}:${body}`));
}

async function slack(env: Env, method: string, params: Record<string, string>) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
    body: new URLSearchParams(params),
  });
  const json = await res.json<any>();
  if (!json.ok) throw new Error(json.error);
  return json;
}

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
  tool("js", "JavaScript を実行し最後の式の値を得る。ネットワーク不可", "code"),
];

const text = (html: string) =>
  html.replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]+>/g, " ").replace(/\s+/g, " ");

const run: Record<string, (env: Env, arg: string) => Promise<string>> = {
  search: async (env, query) =>
    (await env.AI.websearch({ gatewayId: "default", query, limit: 5 })).text(),
  fetch: async (_, url) => text(await (await fetch(url, { signal: AbortSignal.timeout(5_000) })).text()),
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

async function chat(env: Env, messages: any[]) {
  messages = [{ role: "system", content: `${system}\n今日は${new Date().toISOString()}` }, ...messages];
  for (let i = 1; ; i++) {
    const res: any = await env.AI.run(model as any, {
      messages,
      ...(i < steps && { tools }),
      reasoning_effort: "low",
    });
    const m = res.choices?.[0].message;
    if (!m?.tool_calls?.length || i >= steps) return (m?.content ?? res.output_text) as string | null;
    messages.push(m);
    for (const { id, function: f } of m.tool_calls) {
      const args = typeof f.arguments === "string" ? JSON.parse(f.arguments) : f.arguments;
      const content = await run[f.name]?.(env, Object.values(args)[0] as string).catch(String);
      messages.push({ role: "tool", tool_call_id: id, content: String(content).slice(0, 8_000) });
    }
  }
}

async function mention(env: Env, e: any, bot: string) {
  const say = (text: string) => slack(env, "chat.postMessage", { channel: e.channel, text });
  const strip = (text = "") => text.replaceAll(`<@${bot}>`, "").trim();
  const prompt = strip(e.text);

  if (prompt === "/help") return say(usage);

  // すべてを忘れる
  if (prompt === "/bye") {
    await env.KV.put(e.channel, e.ts);
    return say("にゃーん");
  }

  try {
    const { messages } = await slack(env, "conversations.history", {
      channel: e.channel,
      limit: String(n),
      oldest: (await env.KV.get(e.channel)) ?? "0",
    });
    const res = await chat(
      env,
      messages
        .filter((m: any) => strip(m.text))
        .reverse()
        .map((m: any) => ({
          role: m.user === bot ? ("assistant" as const) : ("user" as const),
          content: strip(m.text),
        })),
    );
    if (!res) throw new Error("Empty response");
    await say(res);
  } catch (error) {
    await say(`${error} にゃーん`);
    throw error;
  }
}

export default {
  async fetch(req, env, ctx) {
    const body = await req.text();
    if (!(await verify(req, body, env.SLACK_SIGNING_SECRET))) {
      return new Response(null, { status: 401 });
    }
    const { type, challenge, event, authorizations } = JSON.parse(body);
    if (type === "url_verification") return new Response(challenge);
    const dm = event?.channel_type === "im" && !event.subtype && !event.bot_id;
    // 応答に時間がかかると Slack が再送するので無視
    if ((event?.type === "app_mention" || dm) && !req.headers.has("x-slack-retry-num")) {
      ctx.waitUntil(mention(env, event, authorizations[0].user_id));
    }
    return new Response();
  },
} satisfies ExportedHandler<Env>;
