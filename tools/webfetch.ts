// SPDX-License-Identifier: WTFPL

import type { Ctx, Schema } from "../types";

export const schema = {
  type: "function",
  function: {
    name: "fetch",
    description: "URL のページ本文をテキストで得る",
    parameters: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
  },
} satisfies Schema;

export const untrusted = true;

const text = (html: string) => html.replace(/<(script|style)[\s\S]*?<\/\1>|<[^>]+>/g, " ").replace(/\s+/g, " ");

export const run = async (_: Ctx, { url }: { url: string }) =>
  text(await (await fetch(url, { signal: AbortSignal.timeout(5000) })).text());
