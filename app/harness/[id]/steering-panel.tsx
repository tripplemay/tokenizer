"use client";

import { useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { MdCancel, MdPauseCircleOutline, MdSend } from "react-icons/md";
import Card from "@/components/card";
import { useTimezone } from "@/components/timezone-context";
import { formatDateTimeSeconds } from "@/shared/format";
import { MIN_STEERING_AGENT_FEATURE_VERSION } from "@/shared/agent-feature-version";
import {
  HARNESS_STEERING_KINDS,
  STEERING_REASON_MAX_LENGTH,
  STEERING_TTL_DEFAULT_MINUTES,
  isSteeringDirectiveActive,
  type HarnessSteeringKind
} from "@/shared/harness-steering";

export type SteeringDirectiveViewItem = {
  id: string;
  directiveId: string;
  kind: string;
  targetBatch: string | null;
  reason: string;
  status: string;
  issuedBy: string;
  issuedAt: Date | string;
  expiresAt: Date | string;
  deliveredAt: Date | string | null;
  revokedAt: Date | string | null;
};

export function steeringIssuanceBlocker(input: {
  signingKeyReady: boolean;
  deviceFeatureVersion: number | null | undefined;
}): "signingKeyUnavailable" | "agentUpgradeRequired" | null {
  if (!input.signingKeyReady) return "signingKeyUnavailable";
  if ((input.deviceFeatureVersion ?? 0) < MIN_STEERING_AGENT_FEATURE_VERSION) {
    return "agentUpgradeRequired";
  }
  return null;
}

export function SteeringPanel({
  projectId,
  currentBatch,
  deviceFeatureVersion,
  signingKeyReady,
  directives,
  timezone
}: {
  projectId: string;
  currentBatch: string | null;
  deviceFeatureVersion: number | null | undefined;
  signingKeyReady: boolean;
  directives: SteeringDirectiveViewItem[];
  timezone?: string;
}) {
  const router = useRouter();
  const t = useTranslations("harness.steering");
  const { timezone: contextTimezone } = useTimezone();
  const effectiveTimezone = timezone ?? contextTimezone;
  const [kind, setKind] = useState<HarnessSteeringKind>("pause");
  const [targetBatch, setTargetBatch] = useState<string>(currentBatch ?? "");
  const [reason, setReason] = useState<string>("");
  const [ttlMinutes, setTtlMinutes] = useState<number>(STEERING_TTL_DEFAULT_MINUTES);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const blocker = steeringIssuanceBlocker({ signingKeyReady, deviceFeatureVersion });
  const activeDirective = directives.find((d) => isSteeringDirectiveActive(d)) ?? null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocker) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason || trimmedReason.length > STEERING_REASON_MAX_LENGTH) {
      setError(t("errors.reasonRequired"));
      return;
    }

    setError(null);
    setFeedback(null);
    setSubmitting(true);
    try {
      const response = await fetch("/api/harness/steering", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId,
          kind,
          targetBatch: targetBatch.trim() || null,
          reason: trimmedReason,
          ttlMinutes
        })
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        setError(data.error || t("errors.requestFailed"));
        return;
      }
      setReason("");
      setFeedback(t("issuedFeedback"));
      startTransition(() => router.refresh());
    } catch {
      setError(t("errors.requestFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRevoke(directiveId: string) {
    if (typeof window !== "undefined" && !window.confirm(t("confirmRevoke"))) return;
    setError(null);
    setFeedback(null);
    setRevokingId(directiveId);
    try {
      const response = await fetch(`/api/harness/steering?directiveId=${encodeURIComponent(directiveId)}`, {
        method: "DELETE"
      });
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        setError(data.error || t("errors.requestFailed"));
        return;
      }
      setFeedback(t("revokedFeedback"));
      startTransition(() => router.refresh());
    } catch {
      setError(t("errors.requestFailed"));
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <Card extra="!p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-sm font-bold text-navy-700 dark:text-white">
            <MdPauseCircleOutline className="h-4 w-4 text-brand-500" />
            {t("title")}
          </h3>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t("advisoryNotice")}</p>
        </div>
      </div>

      {activeDirective ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-4 dark:border-amber-500/30 dark:bg-amber-500/10">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
              <span>{t("activeLabel")}:</span>
              <span className="rounded-full bg-white/80 px-2 py-0.5 font-mono text-amber-800 dark:bg-navy-900 dark:text-amber-200">
                {t(`kinds.${activeDirective.kind as HarnessSteeringKind}`)}
              </span>
              <span className="rounded bg-white/60 px-1.5 py-0.5 font-mono text-[11px] dark:bg-navy-900/70">
                {t(`statuses.${activeDirective.status as "pending" | "delivered" | "revoked" | "expired"}`)}
              </span>
              <span className="font-mono text-[11px] text-amber-800/80 dark:text-amber-300/80">
                {activeDirective.targetBatch ?? t("allBatches")}
              </span>
            </div>
            <button
              type="button"
              onClick={() => handleRevoke(activeDirective.directiveId)}
              disabled={revokingId !== null || isPending}
              className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-500/30 dark:bg-navy-900 dark:text-red-300"
            >
              <MdCancel className="h-3.5 w-3.5" />
              {revokingId === activeDirective.directiveId ? t("revoking") : t("revoke")}
            </button>
          </div>
          <p className="mt-2 break-words text-xs text-navy-700 dark:text-gray-200">{activeDirective.reason}</p>
          <p className="mt-1 font-mono text-[11px] text-gray-500 dark:text-gray-400">
            {t("expiresAt", { value: formatDateTimeSeconds(activeDirective.expiresAt, effectiveTimezone) })}
          </p>
        </div>
      ) : (
        <p className="text-xs text-gray-500 dark:text-gray-400">{t("noActive")}</p>
      )}

      {blocker === "signingKeyUnavailable" ? (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          {t("blockedSigningKey")}
        </div>
      ) : blocker === "agentUpgradeRequired" ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          {t("blockedAgentUpgrade", {
            required: MIN_STEERING_AGENT_FEATURE_VERSION,
            actual: deviceFeatureVersion ?? "—"
          })}
        </div>
      ) : null}

      <form onSubmit={handleSubmit} className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <label className="block text-xs">
            <span className="font-medium text-gray-600 dark:text-gray-300">{t("kindLabel")}</span>
            <select
              value={kind}
              onChange={(e) => setKind(e.target.value as HarnessSteeringKind)}
              disabled={blocker !== null || submitting}
              className="mt-1 w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
            >
              {HARNESS_STEERING_KINDS.map((k) => (
                <option key={k} value={k}>
                  {t(`kinds.${k}`)}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-xs">
            <span className="font-medium text-gray-600 dark:text-gray-300">{t("targetBatchLabel")}</span>
            <input
              type="text"
              value={targetBatch}
              onChange={(e) => setTargetBatch(e.target.value)}
              placeholder={t("targetBatchPlaceholder")}
              disabled={blocker !== null || submitting}
              maxLength={128}
              className="mt-1 w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 font-mono text-xs text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
            />
          </label>

          <label className="block text-xs">
            <span className="font-medium text-gray-600 dark:text-gray-300">{t("ttlLabel")}</span>
            <select
              value={ttlMinutes}
              onChange={(e) => setTtlMinutes(Number(e.target.value))}
              disabled={blocker !== null || submitting}
              className="mt-1 w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
            >
              <option value={15}>{t("ttlOptions.15")}</option>
              <option value={60}>{t("ttlOptions.60")}</option>
              <option value={240}>{t("ttlOptions.240")}</option>
              <option value={1440}>{t("ttlOptions.1440")}</option>
            </select>
          </label>
        </div>

        <label className="block text-xs">
          <span className="font-medium text-gray-600 dark:text-gray-300">{t("reasonLabel")}</span>
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder={t("reasonPlaceholder")}
            disabled={blocker !== null || submitting}
            maxLength={STEERING_REASON_MAX_LENGTH}
            rows={2}
            className="mt-1 w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-xs text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
          />
        </label>

        {error ? (
          <p className="text-xs text-red-600 dark:text-red-400">{error}</p>
        ) : null}
        {feedback ? (
          <p className="text-xs text-green-600 dark:text-green-400">{feedback}</p>
        ) : null}

        <button
          type="submit"
          disabled={blocker !== null || submitting || isPending}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <MdSend className="h-3.5 w-3.5" />
          {submitting ? t("submitting") : t("submit")}
        </button>
      </form>
    </Card>
  );
}
