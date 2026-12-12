import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { definePluginApp, experimental_useThread, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import type { ClaudeCredits, ProviderUsage, rpcContract, UsageSnapshot, UsageWindow } from "./server";

const POLL_MS = 60_000;
// Older limits are not shown as current: the rings turn into an error badge.
const STALE_MS = 3 * 60_000;
const PROVIDER_NAMES: Record<string, string> = {
  "claude-code": "Claude",
  codex: "Codex",
  "acp-antigravity": "Antigravity",
  "acp-gemini": "Gemini CLI",
  "acp-grok": "Grok",
  "acp-opencode": "OpenCode",
  pi: "Pi",
};
// bb's own context meter in the composer footer; the rings take its place and
// its percentage becomes the C ring and a row in the rings' popover. Its label
// carries only the percentage, so the token counts come from threads.context.
const CONTEXT_BUTTON = 'button[aria-label^="Context window"]';
const RINGS_ATTR = "data-usage-rings";
const POPOVER_ATTR = "data-usage-rings-popover";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type StoreState = { snapshot: UsageSnapshot | null; error: string | null; loading: boolean };

// One poll shared by the composer rings and the sidebar card.
let storeState: StoreState = { snapshot: null, error: null, loading: false };
const listeners = new Set<() => void>();
let subscribers = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let storeRpc: Rpc | null = null;

function setStore(patch: Partial<StoreState>) {
  storeState = { ...storeState, ...patch };
  for (const listener of listeners) listener();
}

function load(refresh: boolean) {
  if (!storeRpc || storeState.loading) return;
  setStore({ loading: true });
  storeRpc.call("snapshot", { refresh }).then(
    (snapshot) => setStore({ snapshot, error: null, loading: false }),
    (error: unknown) => setStore({ error: error instanceof Error ? error.message : String(error), loading: false }),
  );
}

function useUsage() {
  const rpc = useRpc<typeof rpcContract>();
  const state = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => storeState,
  );
  useEffect(() => {
    storeRpc = rpc;
    subscribers += 1;
    if (subscribers === 1) {
      load(false);
      pollTimer = setInterval(() => load(false), POLL_MS);
    }
    return () => {
      subscribers -= 1;
      if (subscribers === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  }, [rpc]);
  return state;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function isSession(w: UsageWindow) {
  return w.kind === "five-hour" || /session/i.test(w.label);
}

function isWeekly(w: UsageWindow) {
  return w.kind === "weekly" || /week/i.test(w.label);
}

function formatIn(resetsAt: string | null): string {
  if (!resetsAt) return "";
  const minutes = Math.max(0, Math.round((Date.parse(resetsAt) - Date.now()) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d${hours % 24}h` : `${days}d`;
}

function formatAt(resetsAt: string): string {
  const at = new Date(resetsAt);
  const sameDay = at.toDateString() === new Date().toDateString();
  return at.toLocaleString("en-GB", sameDay ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function usd(cents: number | null): string {
  return cents === null ? "?" : `$${(cents / 100).toFixed(2)}`;
}

/** Share of the prepaid credits already spent. */
function creditsSpentPercent(credits: ClaudeCredits): number {
  if (credits.balanceUsdCents === null || !credits.grantedUsdCents) return 0;
  return 100 - (credits.balanceUsdCents / credits.grantedUsdCents) * 100;
}

// Same geometry as bb's context meter: 16px, r 6.5, stroke 3. Its track
// color is too close to the grey fill to read, so the track is a faint tint.
function ringSvg(percent: number): string {
  const circumference = 2 * Math.PI * 6.5;
  const filled = (Math.min(100, Math.max(0, percent)) / 100) * circumference;
  const color = percent >= 90 ? "var(--destructive)" : percent >= 75 ? "var(--warning)" : "var(--muted-foreground)";
  return (
    `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style="flex:none;transform:rotate(-90deg)">` +
    `<circle cx="8" cy="8" r="6.5" fill="none" stroke-width="3" stroke="currentColor" stroke-opacity="0.2"/>` +
    `<circle cx="8" cy="8" r="6.5" fill="none" stroke-width="3" stroke="${color}" stroke-dasharray="${filled} ${circumference}"/>` +
    `</svg>`
  );
}

function errorSvg(): string {
  return (
    `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" style="flex:none">` +
    `<circle cx="8" cy="8" r="8" fill="var(--destructive)"/>` +
    `<rect x="7" y="3.5" width="2" height="6" rx="1" fill="#fff"/><circle cx="8" cy="12" r="1.2" fill="#fff"/></svg>`
  );
}

/** An item with `error` is drawn as a red badge instead of a ring, with the error as its tooltip. */
type RingItem = { key: string; letter: string; percent: number; caption: string; error?: string };
/**
 * `tokens` is null until threads.context answers, or when bb has no usage
 * recorded; `tokensError` is set when that request failed.
 */
type ContextFill = {
  percent: number;
  tokens: { used: number; window: number; estimated: boolean } | null;
  tokensError: string | null;
};

function formatTokens(count: number): string {
  return count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);
}

function contextCaption(context: ContextFill): string {
  if (!context.tokens) return `${context.percent}%`;
  const approx = context.tokens.estimated ? "~" : "";
  return `${approx}${formatTokens(context.tokens.used)}/${formatTokens(context.tokens.window)}`;
}

function contextItem(context: ContextFill): RingItem {
  return { key: "x", letter: "C", percent: context.percent, caption: contextCaption(context) };
}

function providerName(providerId: string): string {
  return PROVIDER_NAMES[providerId] ?? providerId;
}

/** Why the snapshot can't be shown as current, or null when it is fresh. */
function staleProblem(state: StoreState): string | null {
  const { snapshot, error } = state;
  if (!snapshot) return error;
  if (Date.now() - Date.parse(snapshot.fetchedAt) <= STALE_MS) return null;
  const at = new Date(snapshot.fetchedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return `No fresh limits since ${at}${error ? `: ${error}` : ""}`;
}

/** Why the rings for this provider can't be drawn; a provider bb has no usage for is not a problem. */
function limitsProblem(state: StoreState, provider: ProviderUsage | undefined): string | null {
  const stale = staleProblem(state);
  if (stale) return stale;
  if (provider && provider.status !== "ok" && provider.status !== "not_installed") {
    return `${providerName(provider.providerId)}: ${provider.message ?? provider.status}`;
  }
  return null;
}

function ringItems(provider: ProviderUsage, credits: ClaudeCredits | null, context: ContextFill | null): RingItem[] {
  const items: RingItem[] = [];
  const session = provider.windows.find(isSession);
  const weekly = provider.windows.find(isWeekly);
  if (session) items.push({ key: "s", letter: "S", percent: session.usedPercent, caption: formatIn(session.resetsAt) });
  if (weekly) items.push({ key: "w", letter: "W", percent: weekly.usedPercent, caption: formatIn(weekly.resetsAt) });
  // Paid credits only start being spent once a plan window is exhausted.
  const planExhausted = items.some((i) => i.percent >= 100);
  if (context) items.push(contextItem(context));
  if (provider.providerId === "claude-code" && planExhausted && (!credits || credits.error)) {
    const error = credits?.error ?? "Claude Code credentials not found";
    items.push({ key: "c", letter: "$", percent: 0, caption: "?", error });
  } else if (provider.providerId === "claude-code" && planExhausted && credits) {
    items.push({
      key: "c",
      letter: "$",
      percent: creditsSpentPercent(credits),
      caption: credits.balanceUsdCents === null ? "?" : (credits.balanceUsdCents / 100).toFixed(1),
    });
  }
  return items;
}

function ringsHtml(items: RingItem[]): string {
  return items
    .map(
      (item) =>
        `<span style="display:inline-flex;align-items:center;gap:3px"${item.error ? ` title="${escapeHtml(item.error)}"` : ""}>` +
        (item.error ? errorSvg() : ringSvg(item.percent)) +
        (item.letter ? `<span style="font-weight:600;color:var(--foreground)">${item.letter}</span>` : "") +
        `<span style="font-variant-numeric:tabular-nums${item.error ? ";color:var(--destructive)" : ""}">${escapeHtml(item.caption)}</span></span>`,
    )
    .join("");
}

function rowHtml(percent: number, name: string, detail: string): string {
  return (
    `<div style="display:flex;align-items:center;gap:8px;margin:3px 0">${ringSvg(percent)}` +
    `<span style="white-space:nowrap">${escapeHtml(name)}</span>` +
    `<span style="margin-left:auto;padding-left:12px;white-space:nowrap;color:var(--muted-foreground);font-variant-numeric:tabular-nums">${detail}</span></div>`
  );
}

function windowDetail(w: UsageWindow): string {
  const percent = `${Math.round(w.usedPercent)}%`;
  if (!w.resetsAt) return percent;
  return `${percent} · resets in ${formatIn(w.resetsAt)} (${escapeHtml(formatAt(w.resetsAt))})`;
}

/** The full card: every signed-in provider, Claude credits, and the thread's context. */
function cardHtml(state: StoreState, context: ContextFill | null, withRefresh: boolean): string {
  const { snapshot } = state;
  if (!snapshot) return `<div style="color:var(--muted-foreground)">${escapeHtml(state.error ?? "Loading limits…")}</div>`;
  const parts: string[] = [];
  if (context) {
    const tokens = context.tokens
      ? ` · ${context.tokens.estimated ? "~" : ""}${formatTokens(context.tokens.used)} of ${formatTokens(context.tokens.window)} tokens`
      : context.tokensError
        ? ` · <span style="color:var(--destructive)">tokens unavailable: ${escapeHtml(context.tokensError)}</span>`
        : "";
    parts.push(rowHtml(context.percent, "Thread context", `${context.percent}%${tokens}`));
  }
  const stale = staleProblem(state);
  if (stale) parts.push(`<div style="color:var(--destructive);margin:3px 0">${escapeHtml(stale)}</div>`);
  for (const provider of snapshot.providers) {
    if (provider.status === "not_installed") continue;
    const name = providerName(provider.providerId);
    const plan = provider.planLabel ? ` <span style="font-weight:400;color:var(--muted-foreground)">${escapeHtml(provider.planLabel)}</span>` : "";
    const status = provider.status === "ok" ? "" : ` <span style="font-weight:400;color:var(--destructive)">${escapeHtml(provider.message ?? provider.status)}</span>`;
    parts.push(`<div style="margin-top:${parts.length ? 10 : 0}px;font-weight:600">${escapeHtml(name)}${plan}${status}</div>`);
    for (const w of provider.windows) {
      const label = isSession(w) ? "Session" : isWeekly(w) ? "Week" : w.label;
      parts.push(rowHtml(w.usedPercent, label, windowDetail(w)));
    }
    const credits = snapshot.claudeCredits;
    if (provider.providerId === "claude-code" && credits) {
      parts.push(
        credits.error
          ? `<div style="color:var(--destructive);margin:3px 0">Credits: ${escapeHtml(credits.error)}</div>`
          : rowHtml(
              creditsSpentPercent(credits),
              "Credits",
              `${usd(credits.balanceUsdCents)} of ${usd(credits.grantedUsdCents)} left` +
                (credits.monthUsedUsdCents === null ? "" : ` · ${usd(credits.monthUsedUsdCents)} this month`),
            ),
      );
    }
  }
  const updated = new Date(snapshot.fetchedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  parts.push(
    `<div style="display:flex;justify-content:space-between;margin-top:10px;color:var(--muted-foreground)">` +
      `<span>Updated ${updated}</span>` +
      (withRefresh
        ? `<button type="button" data-action="refresh" style="all:unset;cursor:pointer;text-decoration:underline">${state.loading ? "Refreshing…" : "Refresh"}</button>`
        : "") +
      `</div>`,
  );
  return parts.join("");
}

// The browser re-serializes innerHTML (style spacing, attribute order), so
// compare against what we last wrote, not against innerHTML: otherwise every
// write looks like a change and the MutationObserver loops forever.
const lastHtml = new WeakMap<Element, string>();

function setHtml(element: Element, html: string) {
  if (lastHtml.get(element) === html) return;
  lastHtml.set(element, html);
  element.innerHTML = html;
}

function currentThreadId(): string {
  return /\/threads\/(thr_[A-Za-z0-9]+)/.exec(location.pathname)?.[1] ?? "";
}

function contextPercentOf(button: Element): number | null {
  const match = /(\d+)%/.exec(button.getAttribute("aria-label") ?? "");
  return match ? Number(match[1]) : null;
}

/**
 * Replaces bb's context meter in each composer footer with the usage rings.
 * No plugin slot reaches that spot, so this edits the DOM: if bb renames the
 * meter's label, the rings stop appearing and bb's meter shows again.
 */
function ComposerRings() {
  const state = useUsage();
  const [threadId, setThreadId] = useState(currentThreadId);
  const { thread } = experimental_useThread(threadId);
  const providerId = (thread as { providerId?: string } | null)?.providerId;
  const sdk = useSdk();
  const contextRef = useRef<ContextFill | null>(null);
  // Thread and percentage the last threads.context request was made for: bb's
  // meter changes its percentage when the usage changes, so it triggers a refetch.
  const tokensKeyRef = useRef("");
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const providerIdRef = useRef(providerId);
  providerIdRef.current = providerId;
  const syncRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const restoreAll = () => {
      for (const ring of Array.from(document.querySelectorAll(`[${RINGS_ATTR}]`))) ring.remove();
      for (const button of Array.from(document.querySelectorAll<HTMLElement>(CONTEXT_BUTTON))) button.style.display = "";
      popoverRef.current?.remove();
      popoverRef.current = null;
    };

    const renderPopover = () => {
      const popover = popoverRef.current;
      if (!popover) return;
      const html = cardHtml(stateRef.current, contextRef.current, true);
      setHtml(popover, html);
    };

    const togglePopover = (anchor: HTMLElement) => {
      if (popoverRef.current) {
        popoverRef.current.remove();
        popoverRef.current = null;
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const popover = document.createElement("div");
      popover.setAttribute(POPOVER_ATTR, "");
      popover.style.cssText =
        `position:fixed;z-index:60;bottom:${window.innerHeight - rect.top + 6}px;right:${Math.max(8, window.innerWidth - rect.right)}px;` +
        "min-width:260px;padding:12px 14px;font-size:12px;border-radius:var(--radius);border:1px solid var(--border);" +
        "background:var(--popover);color:var(--popover-foreground);box-shadow:var(--shadow-md)";
      popover.addEventListener("click", (event) => {
        if ((event.target as HTMLElement).closest('[data-action="refresh"]')) load(true);
      });
      document.body.append(popover);
      popoverRef.current = popover;
      renderPopover();
    };

    const fetchTokens = (fetchThreadId: string, percent: number) => {
      const key = `${fetchThreadId}:${percent}`;
      if (!fetchThreadId || tokensKeyRef.current === key) return;
      tokensKeyRef.current = key;
      sdk.threads.context({ threadId: fetchThreadId }).then(
        ({ usage }) => {
          if (tokensKeyRef.current !== key || !contextRef.current) return;
          contextRef.current = {
            ...contextRef.current,
            tokens: usage ? { used: usage.usedTokens, window: usage.modelContextWindow, estimated: usage.estimated } : null,
            tokensError: null,
          };
          syncRef.current?.();
        },
        (error: unknown) => {
          if (tokensKeyRef.current !== key || !contextRef.current) return;
          // Old counts would not match the new percentage, so they go; the next
          // percentage change or thread switch retries.
          contextRef.current = { ...contextRef.current, tokens: null, tokensError: error instanceof Error ? error.message : String(error) };
          syncRef.current?.();
        },
      );
    };

    const sync = () => {
      const nextThread = currentThreadId();
      setThreadId((previous) => (previous === nextThread ? previous : nextThread));
      const snapshot = stateRef.current.snapshot;
      const entry = snapshot?.providers.find((p) => p.providerId === providerIdRef.current);
      const provider = entry?.status === "ok" ? entry : undefined;
      const credits = snapshot?.claudeCredits ?? null;
      const problem = limitsProblem(stateRef.current, entry);
      // Without limit rings bb's own meter stays, so the context ring alone never replaces it.
      const hasLimits = provider ? ringItems(provider, credits, null).length > 0 : false;
      for (const button of Array.from(document.querySelectorAll<HTMLElement>(CONTEXT_BUTTON))) {
        let rings = button.nextElementSibling as HTMLElement | null;
        if (!rings?.hasAttribute(RINGS_ATTR)) rings = null;
        if (!problem && (!provider || !hasLimits)) {
          rings?.remove();
          button.style.display = "";
          continue;
        }
        const percent = contextPercentOf(button);
        const sameThread = tokensKeyRef.current.startsWith(`${nextThread}:`);
        contextRef.current =
          percent === null
            ? null
            : {
                percent,
                tokens: sameThread ? (contextRef.current?.tokens ?? null) : null,
                tokensError: sameThread ? (contextRef.current?.tokensError ?? null) : null,
              };
        if (percent !== null) fetchTokens(nextThread, percent);
        const context = contextRef.current;
        const items: RingItem[] =
          problem || !provider
            ? [{ key: "e", letter: "", percent: 0, caption: "no limits", error: problem ?? "" }, ...(context ? [contextItem(context)] : [])]
            : ringItems(provider, credits, context);
        if (!rings) {
          const created = document.createElement("button");
          created.type = "button";
          rings = created;
          rings.setAttribute(RINGS_ATTR, "");
          rings.setAttribute("aria-label", "Usage limits");
          rings.style.cssText =
            "all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:8px;height:32px;padding:0 6px;" +
            "font-size:12px;color:var(--muted-foreground);border-radius:var(--radius)";
          rings.addEventListener("click", (event) => {
            event.stopPropagation();
            togglePopover(event.currentTarget as HTMLElement);
          });
          button.insertAdjacentElement("afterend", rings);
        }
        button.style.display = "none";
        const html = ringsHtml(items);
        setHtml(rings, html);
      }
      renderPopover();
    };
    syncRef.current = sync;

    const closeOnOutsideClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (popoverRef.current && !target.closest(`[${POPOVER_ATTR}],[${RINGS_ATTR}]`)) {
        popoverRef.current.remove();
        popoverRef.current = null;
      }
    };
    // Our own writes also trigger the observer; sync only writes on a change,
    // so the loop settles after one pass.
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-label"] });
    document.addEventListener("click", closeOnOutsideClick);
    // Reset times count down between polls.
    const tick = setInterval(sync, 30_000);
    sync();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      document.removeEventListener("click", closeOnOutsideClick);
      clearInterval(tick);
      syncRef.current = null;
      restoreAll();
    };
  }, []);

  useEffect(() => {
    syncRef.current?.();
  }, [state, providerId]);

  return null;
}

function FooterCard() {
  const state = useUsage();
  return (
    <div className="p-2">
      <div
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('[data-action="refresh"]')) load(true);
        }}
        style={{ fontSize: 12 }}
        dangerouslySetInnerHTML={{ __html: cardHtml(state, null, true) }}
      />
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "composer-rings", component: ComposerRings });
  app.experimental_sidebarFooter.register({
    kind: "disclosure",
    id: "usage-rings",
    label: "Usage limits",
    icon: "Gauge",
    component: FooterCard,
  });
});
