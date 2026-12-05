// SPDX-License-Identifier: WTFPL

import type { Env } from "./main";
import { hmac, slack, upload } from "./slack";

export type Ctx = { env: Env; channel: string; origin: string };

/** KiwiMix-XL V3 https://civitai.com/models/264709?modelVersionId=1075361 */
export const image = {
  model: "urn:air:sdxl:checkpoint:civitai:264709@1075361",
  // ベースのプロンプト。LLM はこれを元に全体を書き換える。NoobAI-XL 系は品質タグが前提
  prompt:
    "masterpiece, best quality, amazing quality, very aesthetic, absurdres, newest, 1girl, solo, cat ears, cat tail, dark brown hair, sleepy smile, messy hair, oversized shirt, upper body, cute",
  negativePrompt:
    "worst quality, low quality, lowres, blurry, jpeg artifacts, bad anatomy, bad hands, text, watermark, signature, multiple tails, two tails",
  scheduler: "eulerA",
  steps: 28,
  cfgScale: 5,
  width: 832,
  height: 1216,
  clipSkip: 2,
};

async function civitai(env: Env, path: string, init?: RequestInit) {
  const res = await fetch(`https://orchestration.civitai.com${path}`, {
    ...init,
    headers: { authorization: `Bearer ${env.CIVITAI_API_TOKEN}`, "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(`Civitai ${res.status} ${await res.text()}`);
  return res.json<any>();
}

/** コールバック URL に付けるチャンネルの署名 */
export const sign = (env: Env, channel: string) => hmac(env.SLACK_SIGNING_SECRET, `civitai:${channel}`);

/** 画像の生成を依頼して生成パラメータを得る。prompt が空ならベースのまま。完成すると Civitai が callback を呼ぶ */
export async function generate({ env, channel, origin }: Ctx, prompt: string) {
  const callback = new URL("/civitai", origin);
  callback.searchParams.set("channel", channel);
  callback.searchParams.set("sig", await sign(env, channel));
  const input = {
    ...image,
    prompt: prompt || image.prompt,
    seed: Math.floor(Math.random() * 2 ** 32),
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
  return input;
}

/** Civitai からの完了通知を受けて画像を投稿する */
export async function completed(env: Env, channel: string, workflowId: string) {
  // 同じ通知が何度届いても 1 回だけ投稿する
  const key = `civitai:${workflowId}`;
  if (await env.KV.get(key)) return;
  await env.KV.put(key, "1", { expirationTtl: 86_400 });
  // 通知の内容は信用せず、自分のトークンで状態を取り直す
  const workflow = await civitai(env, `/v2/consumer/workflows/${encodeURIComponent(workflowId)}`);
  const output = workflow.steps?.[0]?.output?.images?.[0];
  if (workflow.status !== "succeeded" || !output?.url) {
    await slack(env, "chat.postMessage", { channel, text: `うまく描けなかったにゃん (${workflow.status})` });
    return;
  }
  const res = await fetch(output.url);
  if (!res.ok) throw new Error(`Image ${res.status}`);
  const type = res.headers.get("content-type") ?? "";
  await upload(env, channel, await res.arrayBuffer(), `daraz.${type.includes("png") ? "png" : "jpg"}`);
}
