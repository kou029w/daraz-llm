// SPDX-License-Identifier: WTFPL

import type { Ctx, Schema } from "../types";

export const schema = {
  type: "function",
  function: {
    name: "weather",
    description: "気象庁の天気予報 (3日詳細・週間) を得る。area は府県予報区の名前 (例: 鳥取, 東京, 宗谷)",
    parameters: { type: "object", properties: { area: { type: "string" } }, required: ["area"] },
  },
} satisfies Schema;

const get = (path: string) => fetch(`https://www.jma.go.jp/bosai/${path}`, { signal: AbortSignal.timeout(5000) });

export async function run(_: Ctx, { area }: { area: string }) {
  const { offices } = await (await get("common/const/area.json")).json<any>();
  const code = Object.keys(offices).find((k) => offices[k].name.includes(area.trim()));
  if (!code) return `該当なし。府県予報区: ${Object.values<any>(offices).map((o) => o.name).join(" ")}`;
  // 天気コードの表は予報ページの TELOPS にある: 100:["100.svg","500.svg","100","晴","CLEAR"]
  const telops = Object.fromEntries(
    [...(await (await get("forecast/")).text()).matchAll(/(\d{3}):\["[^"]*","[^"]*","\d+","([^"]*)"/g)].map(
      ([, c, t]) => [c, JSON.parse(`"${t}"`)],
    ),
  );
  const forecast = await (await get(`forecast/data/forecast/${code}.json`)).json();
  return JSON.stringify(forecast, (k, v) => (k === "weatherCodes" ? v.map((c: string) => telops[c] ?? c) : v));
}
