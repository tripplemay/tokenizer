import type { AbstractIntlMessages } from "next-intl";

export const CLIENT_MESSAGE_NAMESPACES = [
  "app",
  "nav",
  "relative",
  "clientStatus",
  "footer",
  "chart",
  "errorBoundary",
  "upgradeBanner",
  "budgets",
  "admin",
  "enrollFlow",
  "timezoneSwitcher"
] as const;

type MessageDict = Record<string, unknown>;

function isPlainObject(value: unknown): value is MessageDict {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Prunes the full server message catalog down to ONLY namespaces and subtrees
 * actually referenced by `"use client"` components, shrinking SSR hydration payloads.
 */
export function pickClientMessages(messages: AbstractIntlMessages | MessageDict): AbstractIntlMessages {
  const source = messages as MessageDict;
  const out: MessageDict = {};

  for (const ns of CLIENT_MESSAGE_NAMESPACES) {
    if (source[ns] !== undefined) {
      out[ns] = source[ns];
    }
  }

  if (isPlainObject(source.devices) && source.devices.agentReleaseBadge !== undefined) {
    out.devices = {
      agentReleaseBadge: source.devices.agentReleaseBadge
    };
  }

  if (isPlainObject(source.modelDetail) && source.modelDetail.range !== undefined) {
    out.modelDetail = {
      range: source.modelDetail.range
    };
  }

  if (isPlainObject(source.harness)) {
    const harnessClient: MessageDict = {};
    for (const key of ["confirm", "approve", "reject", "notePlaceholder", "editor", "steering"] as const) {
      if (source.harness[key] !== undefined) {
        harnessClient[key] = source.harness[key];
      }
    }
    if (isPlainObject(source.harness.status) && source.harness.status.intent !== undefined) {
      harnessClient.status = { intent: source.harness.status.intent };
    }
    if (Object.keys(harnessClient).length > 0) {
      out.harness = harnessClient;
    }
  }

  return out as AbstractIntlMessages;
}
