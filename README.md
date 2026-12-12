# Usage Rings for BB

Compact usage rings (`S` session, `W` weekly, `C` context tokens, `$` Claude prepaid credits) in the BB composer footer, plus an expanded multi-provider card on click and in the sidebar footer.

![Composer rings](./screenshots/composer-rings.png)

![Expanded usage card](./screenshots/expanded-card.png)

## What it shows

- **Composer footer** replaces BB's built-in context meter with rings for the active thread's provider: session (`S`) and weekly (`W`) limits with reset countdowns, thread context (`C`) with `used/window` token counts (`~` when estimated), and Claude prepaid credits (`$`) once a Claude plan window hits 100%. Rings turn amber at 75% and red at 90%.
- **Error indicators**: if limits fail for more than 3 minutes (or auth expires), a red `! no limits` badge replaces `S`/`W` with the reason on hover while `C` stays visible; unavailable Claude credits show `$ ?`, and errors render in red inside the card.
- **Expanded card** (click the rings or **Usage limits** in the sidebar footer) lists thread context, every signed-in provider's windows with reset times, Claude prepaid credit balance, and a **Refresh** action.
- **Settings**: hosted Claude/GPT quotas under Antigravity are hidden by default so only Gemini quotas show. Enable **Show Antigravity Claude/GPT quotas** in **Settings → Installed plugins → Usage Rings** (or `bb plugin config usage-rings set showAntigravityClaudeGpt true`) to include them.

## Data & privacy

Provider limits are read through BB's built-in usage collector every 60 seconds. If Claude Code credentials (`~/.claude/.credentials.json` and `~/.claude.json`) are present, the server also queries Anthropic's OAuth API (`https://api.anthropic.com/api/oauth`) every 5 minutes to show prepaid credit balance and monthly extra spend.

## Install

Install from the **bb-community** catalog in BB, or locally from source:

```sh
npm install
bb plugin build
bb plugin install .
```
