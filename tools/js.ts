// SPDX-License-Identifier: WTFPL

import variant from "@jitl/quickjs-wasmfile-release-sync";
import wasmModule from "../node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import type { Ctx, Schema } from "../types";

export const schema = {
  type: "function",
  function: {
    name: "js",
    description: "JavaScript を実行し最後の式の値を得る。ネットワーク不可",
    parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  },
} satisfies Schema;

export async function run(_: Ctx, { code }: { code: string }) {
  let i = 0;
  const qjs = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmModule }));
  // Workers では実行中に時計が進まないので割り込み回数で打ち切る
  try {
    return JSON.stringify(qjs.evalCode(code, { shouldInterrupt: () => ++i > 100, memoryLimitBytes: 1 << 22 }));
  } catch (error) {
    return JSON.stringify(error);
  }
}
