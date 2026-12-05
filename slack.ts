// SPDX-License-Identifier: WTFPL

import type { Env } from "./types";

const enc = new TextEncoder();

export async function hmac(secret: string, data: string) {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), algorithm, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))).toHex();
}

export const safeEqual = (a: string, b: string) =>
  a.length === b.length && crypto.subtle.timingSafeEqual(enc.encode(a), enc.encode(b));

export async function verify(req: Request, body: string, secret: string) {
  const ts = req.headers.get("x-slack-request-timestamp");
  const sig = req.headers.get("x-slack-signature") ?? "";
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  return safeEqual(`v0=${await hmac(secret, `v0:${ts}:${body}`)}`, sig);
}

/** JSON で送る。form: JSON 非対応のメソッド (files.getUploadURLExternal) 用 */
export async function slack(env: Env, method: string, params: Record<string, unknown>, form = false) {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      ...(!form && { "content-type": "application/json; charset=utf-8" }),
    },
    body: form ? new URLSearchParams(params as Record<string, string>) : JSON.stringify(params),
  });
  const json = await res.json<any>();
  if (!json.ok) throw new Error(json.error);
  return json;
}

/** Slack にファイルをアップロードして投稿する */
export async function upload(env: Env, channel: string, data: ArrayBuffer, filename: string) {
  const { upload_url, file_id } = await slack(env, "files.getUploadURLExternal", {
    filename,
    length: String(data.byteLength),
  }, true);
  const res = await fetch(upload_url, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: data,
  });
  if (!res.ok) throw new Error(`Upload ${res.status}`);
  await slack(env, "files.completeUploadExternal", {
    files: [{ id: file_id, title: filename }],
    channel_id: channel,
  });
}
