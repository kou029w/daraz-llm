// SPDX-License-Identifier: WTFPL

import type { Ctx, Schema } from "../types";

export const schema = {
  type: "function",
  function: {
    name: "fetch",
    description: "URL のページ本文をテキストで得る。画像は [画像 URL 説明] で示す",
    parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  },
} satisfies Schema;

export const untrusted = true;

/** 属性の値。引用符なしも受け付ける */
const attr = (tag: string, name: string) =>
  tag
    .match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"))
    ?.slice(1)
    .find((x) => x !== undefined);

/** タグを消すと画像の URL も消えるので、相対パスを解決して本文に残す */
const image = (tag: string, base: string) => {
  const src = attr(tag, "src");
  if (!src) return " ";
  try {
    return ` [画像 ${new URL(src, base).href} ${attr(tag, "alt") ?? ""}] `;
  } catch {
    return " ";
  }
};

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', nbsp: " " };

/** <main> があれば本文はその中だけ。メニューで出力の上限を使い切らないように */
const main = (html: string) => html.match(/<main\b[\s\S]*<\/main>/i)?.[0] ?? html;

export const text = (html: string, base: string) =>
  main(html)
    .replace(/<(script|style|svg|noscript|header|nav|footer)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<img\b[^>]*>/gi, (tag) => image(tag, base))
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|nbsp));/gi, (_, dec, hex, name) =>
      dec || hex ? String.fromCodePoint(parseInt(dec ?? hex, dec ? 10 : 16)) : entities[name.toLowerCase()],
    )
    .replace(/\s+/g, " ");

export async function run(_: Ctx, { url }: { url: string }) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  return text(await res.text(), res.url || url);
}
