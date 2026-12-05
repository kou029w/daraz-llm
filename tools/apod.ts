// SPDX-License-Identifier: WTFPL

import type { Ctx, Schema } from "../types";
import { text } from "./webfetch";

export const schema = {
  type: "function",
  function: {
    name: "apod",
    description: "NASA の Astronomy Picture of the Day (APOD) のタイトル・解説・画像 URL を得る。date は YYYY-MM-DD、省略すると最新",
    parameters: { type: "object", properties: { date: { type: "string" } } },
  },
} satisfies Schema;

export const untrusted = true;

/** https://api.nasa.gov/assets/files/apod/APOD-APIs-and-RSS-info.pdf */
const api = "https://science.nasa.gov/wp-json/wp/v2/apod-basic";

export async function run(_: Ctx, { date }: { date?: string }) {
  // 日付は旧 APOD の YYMMDD で指定する
  const yymmdd = date?.match(/^\d{2}(\d{2})-(\d{2})-(\d{2})$/)?.slice(1).join("");
  const res = await fetch(yymmdd ? `${api}/${yymmdd}` : `${api}?per_page=1`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`APOD ${res.status}`);
  const json = await res.json<any>();
  const apod = Array.isArray(json) ? json[0] : json;
  if (!apod) return "該当なし";
  // explanation や credit は HTML なので本文にする
  const plain = (x: unknown) => text(String(x ?? ""), apod.permalink).trim();
  return JSON.stringify({
    date: apod.date,
    title: plain(apod.title),
    media_type: apod.media_type,
    hdurl: apod.hdurl,
    alt: plain(apod.alt),
    explanation: plain(apod.explanation),
    credit: plain(apod.credit),
    permalink: apod.permalink,
  });
}
