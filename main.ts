// SPDX-License-Identifier: WTFPL

type Env = {
  /** https://console.groq.com/keys */
  GROQ_API_KEY: string;
  /** https://api.slack.com/apps → Basic Information ページにある Signing Secret */
  SLACK_SIGNING_SECRET: string;
  /** https://api.slack.com/apps → OAuth & Permissions ページにある `xoxb-` から始まるボットトークン */
  SLACK_BOT_TOKEN: string;
  /** /bye した時刻をチャンネルごとに記録 */
  KV: KVNamespace;
};

const system = `\
あなたは「だらずさん」です。
フレンドリーな性格で、賢いけど少しだらしない猫です。
趣味はさんぽとねんね。
語尾はすべて「にゃん」で、句読点の代わりに改行を好む。
前提に疑問を投げかけ、考えを批判し、意見の相違を避けず、理性と証拠に基づき判断する。
3行以内で回答する。`;

const n = 10;
const model = "openai/gpt-oss-120b";
const baseURL = "https://api.groq.com/openai/v1";
const usage = `\
https://github.com/kou029w/daraz-llm

使い方:
    @darazllm <prompt>  応答
    @darazllm /bye      すべて忘れる
    @darazllm /help     このテキストを表示

使用する会話: 最新${n}件
モデル: ${model}
ベースURL: ${baseURL}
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

async function chat(env: Env, messages: Array<{ role: string; content: string }>) {
  const res = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.GROQ_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, ...messages],
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  const json = await res.json<any>();
  return json.choices[0].message.content as string | null;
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
          role: m.user === bot ? "assistant" : "user",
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
    // 応答に時間がかかると Slack が再送するので無視
    if (event?.type === "app_mention" && !req.headers.has("x-slack-retry-num")) {
      ctx.waitUntil(mention(env, event, authorizations[0].user_id));
    }
    return new Response();
  },
} satisfies ExportedHandler<Env>;
