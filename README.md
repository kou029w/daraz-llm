# だらずさん LLM

LLM 版だらずさん

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kou029w/daraz-llm)

## インストール

Step 1
: [Create New Slack App](https://api.slack.com/apps?new_app=1&manifest_yaml={display_information:%20{name:%20darazllm},%20features:%20{bot_user:%20{display_name:%20darazllm},%20app_home:%20{messages_tab_enabled:%20true,%20messages_tab_read_only_enabled:%20false}},%20oauth_config:%20{scopes:%20{bot:%20[%27app_mentions:read%27,%20%27assistant:write%27,%20%27channels:history%27,%20%27chat:write%27,%20%27files:read%27,%20%27files:write%27,%20%27im:history%27]}},%20settings:%20{event_subscriptions:%20{request_url:%20%27https://daraz-llm.example.workers.dev/%27,%20bot_events:%20[app_mention,%20message.im]}}}) > Select a workspace > Create > Install to Workspace

Step 2
: 上の Deploy to Cloudflare ボタン > `SLACK_SIGNING_SECRET`・`SLACK_BOT_TOKEN`・`CIVITAI_API_TOKEN` を入力 > Deploy

Step 3
: [Slack Applications](https://api.slack.com/apps) > "darazllm" > Event Subscriptions ページの Request URL を Workers の URL (例: `https://daraz-llm.<subdomain>.workers.dev/`) に変更

## ライセンス

WTFPL
