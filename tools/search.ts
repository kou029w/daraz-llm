// SPDX-License-Identifier: WTFPL

import type { Ctx, Schema } from "../types";

export const schema = {
  type: "function",
  function: {
    name: "search",
    description: "Web を検索して URL とタイトルの一覧を得る。内容は fetch で確かめる",
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
} satisfies Schema;

export const untrusted = true;

export const run = async ({ env }: Ctx, { query }: { query: string }) =>
  (await env.AI.websearch({ gatewayId: "default", query, limit: 5 })).text();
