import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const windowSchema = z.object({
  label: z.string(),
  kind: z.string().nullable(),
  usedPercent: z.number(),
  resetsAt: z.string().nullable(),
});
export type UsageWindow = z.infer<typeof windowSchema>;

const providerSchema = z.object({
  providerId: z.string(),
  status: z.string(),
  planLabel: z.string().nullable(),
  message: z.string().nullable(),
  windows: z.array(windowSchema),
});
export type ProviderUsage = z.infer<typeof providerSchema>;

const creditsSchema = z.object({
  extraUsageEnabled: z.boolean(),
  monthUsedUsdCents: z.number().nullable(),
  monthlyLimitUsdCents: z.number().nullable(),
  balanceUsdCents: z.number().nullable(),
  grantedUsdCents: z.number().nullable(),
  error: z.string().nullable(),
});
export type ClaudeCredits = z.infer<typeof creditsSchema>;

const snapshotSchema = z.object({
  fetchedAt: z.string(),
  providers: z.array(providerSchema),
  claudeCredits: creditsSchema.nullable(),
});
export type UsageSnapshot = z.infer<typeof snapshotSchema>;

export const rpcContract = defineRpcContract({
  snapshot: {
    input: z.object({ refresh: z.boolean() }),
    output: snapshotSchema,
  },
});

// Provider usage refreshes itself about once a minute; a shorter cache would
// only add calls to the Anthropic API.
const CACHE_MS = 60_000;
// The Anthropic usage endpoint answers 429 when polled often (Claude Code polls
// it too), and the prepaid balance moves slowly.
const CREDITS_CACHE_MS = 5 * 60_000;
const ANTHROPIC_API = "https://api.anthropic.com/api/oauth";
// A failed read may reuse the last good data only this long; after that the
// error is reported instead of old numbers.
const STALE_MS = 3 * 60_000;
const CREDITS_STALE_MS = 15 * 60_000;

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    showAntigravityClaudeGpt: {
      type: "boolean",
      label: "Show Antigravity Claude/GPT quotas",
      description:
        "Include hosted Claude and GPT windows under Antigravity. Off by default so only Gemini quotas appear.",
      default: false,
    },
  });

  let cached: { at: number; value: UsageSnapshot } | null = null;
  let credits: { at: number; value: ClaudeCredits | null } | null = null;
  let lastGoodCredits: { at: number; value: ClaudeCredits } | null = null;
  const lastOkProviders = new Map<string, { at: number; value: ProviderUsage }>();

  settings.onChange(() => {
    cached = null;
  });

  async function readClaudeCreditsCached(refresh: boolean): Promise<ClaudeCredits | null> {
    if (credits && Date.now() - credits.at < (refresh ? CACHE_MS : CREDITS_CACHE_MS)) return credits.value;
    const fresh = await readClaudeCredits();
    if (fresh && !fresh.error) lastGoodCredits = { at: Date.now(), value: fresh };
    // A failed read briefly keeps the last good balance: the endpoint answers 429 now and then.
    const value =
      fresh?.error && lastGoodCredits && Date.now() - lastGoodCredits.at < CREDITS_STALE_MS ? lastGoodCredits.value : fresh;
    credits = { at: Date.now(), value };
    return value;
  }

  async function readProviders(refresh: boolean): Promise<ProviderUsage[]> {
    const [{ showAntigravityClaudeGpt }, response] = await Promise.all([
      settings.get(),
      bb.sdk.system.usageLimits({ refresh }),
    ]);
    return Object.entries(response).map(([providerId, entry]) => {
      const raw = entry as Record<string, unknown>;
      const windows = Array.isArray(raw.windows)
        ? (raw.windows as Record<string, unknown>[])
            .filter((window) => {
              // Antigravity includes a separate quota for hosted Claude/GPT models;
              // hidden by default so only Gemini quotas appear unless enabled in settings.
              if (providerId === "acp-antigravity" && !showAntigravityClaudeGpt) {
                const model = typeof window.model === "string" ? window.model : "";
                const label = typeof window.label === "string" ? window.label : "";
                if (/\b(claude|gpt)\b/i.test(model) || /\b(claude|gpt)\b/i.test(label)) return false;
              }
              return true;
            })
            .map((window) => ({
              label: String(window.label ?? ""),
              kind: typeof window.kind === "string" ? window.kind : null,
              usedPercent: Number(window.usedPercent ?? 0),
              resetsAt: typeof window.resetsAt === "string" ? window.resetsAt : null,
            }))
        : [];
      return {
        providerId,
        status: String(raw.status),
        planLabel: typeof raw.planLabel === "string" ? raw.planLabel : null,
        message: typeof raw.message === "string" ? raw.message : null,
        windows,
      };
    });
  }

  // bb's Claude Code usage reports only the session and weekly windows; the
  // prepaid balance and the month's extra usage come from the same OAuth API
  // Claude Code's /usage reads, with the token Claude Code keeps refreshed.
  async function readClaudeCredits(): Promise<ClaudeCredits | null> {
    const home = homedir();
    let token: string;
    let organizationId: string;
    try {
      const credentials = JSON.parse(await readFile(join(home, ".claude", ".credentials.json"), "utf8"));
      const config = JSON.parse(await readFile(join(home, ".claude.json"), "utf8"));
      token = credentials?.claudeAiOauth?.accessToken;
      organizationId = config?.oauthAccount?.organizationUuid;
    } catch {
      return null;
    }
    if (!token || !organizationId) return null;

    const headers = { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" };
    const getJson = async (path: string) => {
      const response = await fetch(`${ANTHROPIC_API}${path}`, { headers, signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
      return (await response.json()) as Record<string, any>;
    };
    try {
      // The balance drives the third ring; the month's spend from /usage is
      // extra detail, so a rate-limited /usage does not hide the balance.
      const [prepaid, usage] = await Promise.all([
        getJson(`/organizations/${organizationId}/prepaid/credits`),
        getJson("/usage").catch((error: unknown) => {
          bb.log.warn(`claude /usage unavailable: ${error instanceof Error ? error.message : String(error)}`);
          return null;
        }),
      ]);
      const extra = usage?.extra_usage ?? {};
      const tranches: { granted_amount_minor_units?: number }[] = prepaid.tranches ?? [];
      const granted = tranches.reduce((sum, tranche) => sum + (tranche.granted_amount_minor_units ?? 0), 0);
      return {
        extraUsageEnabled: extra.is_enabled === true,
        monthUsedUsdCents: typeof extra.used_credits === "number" ? extra.used_credits : null,
        monthlyLimitUsdCents: typeof extra.monthly_limit === "number" ? extra.monthly_limit : null,
        balanceUsdCents: typeof prepaid.amount === "number" ? prepaid.amount : null,
        grantedUsdCents: granted > 0 ? granted : null,
        error: null,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      bb.log.warn(`claude credits unavailable: ${message}`);
      return {
        extraUsageEnabled: false,
        monthUsedUsdCents: null,
        monthlyLimitUsdCents: null,
        balanceUsdCents: null,
        grantedUsdCents: null,
        error: message.includes("401") ? "Claude token expired: open Claude Code to refresh it" : message,
      };
    }
  }

  bb.rpc.register(rpcContract, {
    snapshot: async ({ refresh }) => {
      if (!refresh && cached && Date.now() - cached.at < CACHE_MS) return cached.value;
      const [fresh, claudeCredits] = await Promise.all([readProviders(refresh), readClaudeCreditsCached(refresh)]);
      // bb's usage collection fails now and then for a single read; keep the
      // last good windows for a few polls instead of flashing an error.
      const now = Date.now();
      const providers = fresh.map((provider) => {
        if (provider.status === "ok") lastOkProviders.set(provider.providerId, { at: now, value: provider });
        const previous = lastOkProviders.get(provider.providerId);
        return provider.status === "error" && previous && now - previous.at < STALE_MS ? previous.value : provider;
      });
      const value = { fetchedAt: new Date().toISOString(), providers, claudeCredits };
      cached = { at: Date.now(), value };
      return value;
    },
  });
}
