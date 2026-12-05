// SPDX-License-Identifier: WTFPL

import variant from "@jitl/quickjs-wasmfile-release-sync";
import wasmModule from "./node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";

type Env = {
  /** https://api.slack.com/apps → Basic Information ページにある Signing Secret */
  SLACK_SIGNING_SECRET: string;
  /** https://api.slack.com/apps → OAuth & Permissions ページにある `xoxb-` から始まるボットトークン */
  SLACK_BOT_TOKEN: string;
  /** https://civitai.com/user/account → API Keys で作成した API キー */
  CIVITAI_API_TOKEN: string;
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
/** KiwiMix-XL https://civitai.com/models/264709 */
const imageModel = { id: 264709, version: "V3" };
// NoobAI-XL 系は品質タグが前提
const imagePrompt =
  "masterpiece, best quality, amazing quality, very aesthetic, absurdres, newest, 1girl, solo, cat ears, cat tail, dark brown hair, sleepy smile, messy hair, oversized shirt, upper body, cute";
const imageNegative =
  "worst quality, low quality, lowres, blurry, jpeg artifacts, bad anatomy, bad hands, text, watermark, signature, multiple tails, two tails";
const usage = `\
https://github.com/kou029w/daraz-llm

使い方:
    @darazllm <prompt>  応答
    @darazllm /bye      すべて忘れる
    @darazllm /help     このテキストを表示

使用する会話: 最新${n}件
モデル: ${model}
画像: KiwiMix-XL ${imageModel.version}
ツール: search, fetch, js, image (最大${steps}ステップ)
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
  tool(
    "image",
    "だらずさんの画像を生成して投稿する。prompt には追加する英語のタグをカンマ区切りで書く (例: holding fish, sunset)。不要なら空文字",
    "prompt",
  ),
];

const text = (html: string) =>
  html.replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]+>/g, " ").replace(/\s+/g, " ");

type Ctx = { env: Env; channel: string; origin: string };

async function civitai(env: Env, path: string, init?: RequestInit) {
  const res = await fetch(`https://orchestration.civitai.com${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env.CIVITAI_API_TOKEN}`, "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`Civitai ${res.status} ${await res.text()}`);
  return res.json<any>();
}

const hmacKey = (secret: string) =>
  crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

/** コールバック URL に付けるチャンネルの署名 */
async function sign(env: Env, channel: string) {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env.SLACK_SIGNING_SECRET), enc.encode(`civitai:${channel}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function verifyChannel(env: Env, channel: string, sig: string) {
  const bytes = Uint8Array.from(sig.match(/../g) ?? [], (b) => parseInt(b, 16));
  return crypto.subtle.verify("HMAC", await hmacKey(env.SLACK_SIGNING_SECRET), bytes, enc.encode(`civitai:${channel}`));
}

/** 画像の生成を依頼して生成パラメータを得る。完成すると Civitai が callback を呼ぶ */
async function generate({ env, channel, origin }: Ctx, prompt: string) {
  const model = await fetch(`https://civitai.com/api/v1/models/${imageModel.id}`);
  if (!model.ok) throw new Error(`Civitai ${model.status} ${await model.text()}`);
  const { modelVersions } = await model.json<any>();
  const version = modelVersions.find((v: any) => v.name === imageModel.version);
  if (!version) throw new Error(`KiwiMix-XL ${imageModel.version} が見つからない`);
  const callback = new URL("/civitai", origin);
  callback.searchParams.set("channel", channel);
  callback.searchParams.set("sig", await sign(env, channel));
  const input = {
    model: `urn:air:sdxl:checkpoint:civitai:${imageModel.id}@${version.id}`,
    prompt: [imagePrompt, prompt].filter(Boolean).join(", "),
    negativePrompt: imageNegative,
    scheduler: "eulerA",
    steps: 28,
    cfgScale: 5,
    width: 832,
    height: 1216,
    seed: Math.floor(Math.random() * 2 ** 32),
    clipSkip: 2,
    quantity: 1,
  };
  await civitai(env, "/v2/consumer/workflows", {
    method: "POST",
    body: JSON.stringify({
      // 無料の Blue Buzz を優先して使い、足りなければ購入した Buzz を使う
      currencies: ["blue", "green", "yellow"],
      allowMatureContent: false,
      callbacks: [
        {
          url: callback.href,
          type: ["workflow:succeeded", "workflow:failed", "workflow:expired", "workflow:canceled"],
        },
      ],
      steps: [
        {
          $type: "textToImage",
          input,
        },
      ],
    }),
  });
  return { ...input, model: `KiwiMix-XL ${imageModel.version} (${input.model})` };
}

/** Civitai からの完了通知を受けて画像を投稿する */
async function completed(env: Env, channel: string, workflowId: string) {
  // 同じ通知が何度届いても 1 回だけ投稿する
  const key = `civitai:${workflowId}`;
  if (await env.KV.get(key)) return;
  await env.KV.put(key, "1", { expirationTtl: 86_400 });
  // 通知の内容は信用せず、自分のトークンで状態を取り直す
  const workflow = await civitai(env, `/v2/consumer/workflows/${encodeURIComponent(workflowId)}`);
  const image = workflow.steps?.[0]?.output?.images?.[0];
  if (workflow.status !== "succeeded" || !image?.url) {
    await slack(env, "chat.postMessage", { channel, text: `うまく描けなかったにゃん (${workflow.status})` });
    return;
  }
  const res = await fetch(image.url);
  if (!res.ok) throw new Error(`Image ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  await upload(env, channel, await res.arrayBuffer(), `daraz.${type.includes("png") ? "png" : "jpg"}`);
}

/** Slack にファイルをアップロードして投稿する */
async function upload(env: Env, channel: string, data: ArrayBuffer, filename: string) {
  const { upload_url, file_id } = await slack(env, "files.getUploadURLExternal", {
    filename,
    length: String(data.byteLength),
  });
  const res = await fetch(upload_url, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: data,
  });
  if (!res.ok) throw new Error(`Upload ${res.status}`);
  await slack(env, "files.completeUploadExternal", {
    files: JSON.stringify([{ id: file_id, title: filename }]),
    channel_id: channel,
  });
}

const run: Record<string, (ctx: Ctx, arg: string) => Promise<string>> = {
  image: async (ctx, prompt) => {
    const params = await generate(ctx, prompt.trim());
    return `画像の生成を依頼した。完成したら自動で投稿される。生成パラメータ: ${JSON.stringify(params)}`;
  },
  search: async ({ env }, query) =>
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

async function chat(ctx: Ctx, messages: any[]) {
  const { env } = ctx;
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
      const content = await run[f.name]?.(ctx, String(Object.values(args)[0] ?? "")).catch((error) => {
        console.error(f.name, error);
        return String(error);
      });
      messages.push({ role: "tool", tool_call_id: id, content: String(content).slice(0, 8_000) });
    }
  }
}

async function mention(env: Env, e: any, bot: string, origin: string) {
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
      { env, channel: e.channel, origin },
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
    const url = new URL(req.url);
    if (url.pathname === "/civitai") {
      const channel = url.searchParams.get("channel") ?? "";
      if (!(await verifyChannel(env, channel, url.searchParams.get("sig") ?? ""))) {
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
