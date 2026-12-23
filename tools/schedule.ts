// SPDX-License-Identifier: WTFPL

import type { Ctx, Schema } from "../types";

export const schema = {
  type: "function",
  function: {
    name: "schedule",
    description:
      "このチャンネルの定期実行を全文で上書きする。1行目に cron 式 (日本時間。分 時 日 月 曜日。分は無視し毎時0分に判定)、2行目以降に実行時の指示を書く。1000字まで。空で解除。変えない部分は一字一句そのまま書く。例: 1行目「0 9 * * 1」2行目「今週のニュースを検索して要点をまとめ、内容に合う場面の画像も投稿する」",
    parameters: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
  },
} satisfies Schema;

export const writes = true;

export async function run({ env, channel, user, origin }: Ctx, { content }: { content: string }) {
  content = content.trim().slice(0, 1000);
  if (!content) return env.KV.delete(`schedule:${channel}`).then(() => "定期実行を解除した");
  if (!/^[\d*,/-]+( +[\d*,/-]+){4} *\n/.test(content)) return "1行目に cron 式 (5項目)、2行目以降に指示を書く";
  await env.KV.put(`schedule:${channel}`, content, { metadata: { user, date: Date(), origin } });
  return "定期実行を設定した";
}

/** cron 式の1項目 (*, n, a-b, /step, カンマ区切り) が value に当たるか */
const matches = (expr: string, value: number, min: number, max: number) =>
  expr.split(",").some((part) => {
    const [range, step] = part.split("/");
    const [a, b = step ? max : a] = range === "*" ? [min, max] : range.split("-").map(Number);
    return a <= value && value <= b && (value - a) % Number(step ?? 1) === 0;
  });

/** 日本時間で cron 式に当たるか。分は見ず、日と曜日は両方満たす必要がある */
export function due(cron: string, date: Date) {
  const [, hour, dom, month, dow] = cron.split(/\s+/);
  const jst = new Date(date.getTime() + 9 * 3_600_000);
  const day = jst.getUTCDay();
  return (
    matches(hour, jst.getUTCHours(), 0, 23) &&
    matches(dom, jst.getUTCDate(), 1, 31) &&
    matches(month, jst.getUTCMonth() + 1, 1, 12) &&
    (matches(dow, day, 0, 7) || matches(dow, day || 7, 0, 7))
  );
}
