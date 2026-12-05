// SPDX-License-Identifier: WTFPL

export type Env = {
  /** https://api.slack.com/apps → Basic Information ページにある Signing Secret */
  SLACK_SIGNING_SECRET: string;
  /** https://api.slack.com/apps → OAuth & Permissions ページにある `xoxb-` から始まるボットトークン */
  SLACK_BOT_TOKEN: string;
  /** https://civitai.com/user/account → API Keys で作成した API キー */
  CIVITAI_API_TOKEN: string;
  /** /bye した時刻・記憶・定期実行をチャンネルごとに記録 */
  KV: KVNamespace;
  AI: Ai;
  /** Slack のイベントを受けて応答する。waitUntil の 30 秒制限を避ける */
  QUEUE: Queue<Job>;
};

export type Job = { event: any; bot: string; origin: string };

export type Ctx = { env: Env; channel: string; user?: string; origin: string };

export type Schema = {
  type: "function";
  function: { name: string; description: string; parameters: object };
};

export type Tool = {
  schema: Schema;
  run: (ctx: Ctx, args: any) => Promise<string>;
  /** 結果に外部の文章を含む。以後は記憶や定期実行に書き込ませない */
  untrusted?: boolean;
  writes?: boolean;
};
