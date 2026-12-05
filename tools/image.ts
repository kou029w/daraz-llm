// SPDX-License-Identifier: WTFPL

import type { Ctx, Env, Schema } from "../types";
import { hmac, slack, upload } from "../slack";

export const schema = {
  type: "function",
  function: {
    name: "image",
    description:
      "だらずさんの画像を生成して投稿する。外見 (猫耳・尻尾・焦げ茶のぼさぼさ髪) は自動で付く。prompt には場面を英語の Danbooru タグでカンマ区切りで書く: いつ (時間帯・季節・天気)、どこで (場所・背景)、何をしているか (動作・表情・服装・持ち物・構図)。例: night, winter, snowing, kotatsu, sleeping, pajamas, holding mug, from above",
    parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
  },
} satisfies Schema;

/** KiwiMix-XL V3 https://civitai.com/models/264709?modelVersionId=1075361 */
export const input = {
  model: "urn:air:sdxl:checkpoint:civitai:264709@1075361",
  // だらずさんの外見だけ固定し、場面は LLM が書く
  prompt:
    "1girl, solo, cat ears, cat tail, dark brown hair, messy hair",
  negativePrompt:
    "blurry, jpeg artifacts, bad anatomy, bad hands, text, watermark, signature, multiple tails, two tails",
  scheduler: "eulerA",
  steps: 28,
  cfgScale: 5,
  width: 832,
  height: 1216,
  clipSkip: 2,
};

export const usage = `KiwiMix-XL V3 (\`${input.model}\`)
    ${input.width}x${input.height} ${input.scheduler} ${input.steps}steps CFG${input.cfgScale} ClipSkip${input.clipSkip}
    固定プロンプト: ${input.prompt}
    ネガティブ: ${input.negativePrompt}`;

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

/** 画像の生成を依頼する。完成すると Civitai が callback を呼ぶ */
export async function run({ env, channel, origin }: Ctx, { prompt }: { prompt: string }) {
  const callback = new URL("/civitai", origin);
  callback.searchParams.set("channel", channel);
  callback.searchParams.set("sig", await sign(env, channel));
  const params = {
    ...input,
    prompt: [input.prompt, prompt.trim()].filter(Boolean).join(", "),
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
          input: params,
        },
      ],
    }),
  });
  return `画像の生成を依頼した。完成したら自動で投稿される。生成パラメータ: ${JSON.stringify(params)}`;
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
