// SPDX-License-Identifier: WTFPL

import type { Ctx, Schema } from "../types";

export const schema = {
  type: "function",
  function: {
    name: "memory",
    description: "記憶を全文で上書きする。残す記憶も含めて書く。1000字まで",
    parameters: { type: "object", properties: { content: { type: "string" } }, required: ["content"] },
  },
} satisfies Schema;

export const writes = true;

export async function run({ env, channel, user }: Ctx, { content }: { content: string }) {
  await env.KV.put(`memory:${channel}`, content.trim().slice(0, 1000), { metadata: { user, date: Date() } });
  return "記憶した";
}
