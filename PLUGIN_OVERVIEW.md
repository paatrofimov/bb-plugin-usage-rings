Keep your current provider's session limit, weekly limit, thread context size, and Claude prepaid credits visible without leaving the composer.

## What you get

- **Composer rings** replace BB's built-in context meter with compact gauges for the active thread: `S` (session window + reset countdown), `W` (weekly window + reset countdown), `C` (thread context in `used/window` tokens, prefixed with `~` when estimated), and `$` (Claude prepaid credits, shown once a Claude plan window reaches 100%). Rings turn amber at 75% and red at 90%.
- **Clear error states**: instead of silently displaying stale numbers, missing or expired provider limits show a red `! no limits` badge (with the reason on hover) while keeping the `C` ring, and unavailable Claude credits show a red `$ ?` badge.
- **Expanded popover and sidebar card**: click the rings — or open **Usage limits** in the sidebar footer — for every signed-in provider, exact reset times, thread context usage, Claude credit balance, red error messages when a fetch fails, and a manual Refresh button.
- **Clean Antigravity view**: hosted Claude and GPT quotas under Antigravity are hidden by default so only Gemini quotas appear. Turn on **Show Antigravity Claude/GPT quotas** in plugin settings if you use them.

## How it works and requirements

Provider limits come from BB's built-in usage collector (no extra keys required) and refresh every 60 seconds, tolerating brief glitches up to 3 minutes before surfacing an error.

Claude prepaid credit tracking is optional: when `~/.claude/.credentials.json` and `~/.claude.json` exist locally, the plugin calls Anthropic's OAuth usage endpoints (`https://api.anthropic.com/api/oauth`) every 5 minutes using your existing Claude Code session token.
