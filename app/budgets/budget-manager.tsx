"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { MdAdd, MdDeleteOutline, MdEdit, MdWarningAmber } from "react-icons/md";
import Card from "@/components/card";
import type { BudgetLevel, BudgetScopeType, BudgetStatus } from "@/shared/budget";
import { formatTokens, formatUsd } from "@/shared/format";

type ProjectOption = {
  id: string;
  name: string;
};

const LEVEL_STYLES: Record<
  BudgetLevel,
  { badge: string; bar: string; cardBorder: string }
> = {
  ok: {
    badge: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
    bar: "bg-brand-500",
    cardBorder: ""
  },
  warn: {
    badge: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
    bar: "bg-amber-500",
    cardBorder: "border border-amber-300 dark:border-amber-500/50"
  },
  crit: {
    badge: "bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300",
    bar: "bg-red-500",
    cardBorder: "border border-red-300 dark:border-red-500/50"
  },
  over: {
    badge: "bg-rose-200 text-rose-900 dark:bg-rose-600/30 dark:text-rose-200",
    bar: "bg-rose-700 dark:bg-rose-500",
    cardBorder: "border-2 border-red-500 dark:border-red-500"
  }
};

export function BudgetManager({
  initialBudgets,
  projects,
  models
}: {
  initialBudgets: BudgetStatus[];
  projects: ProjectOption[];
  models: string[];
}) {
  const router = useRouter();
  const t = useTranslations();

  const [scopeType, setScopeType] = useState<BudgetScopeType>("user");
  const [projectKey, setProjectKey] = useState<string>(projects[0]?.id ?? "");
  const [modelKey, setModelKey] = useState<string>(models[0] ?? "");
  const [monthlyCap, setMonthlyCap] = useState<string>("50");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editCap, setEditCap] = useState<string>("");
  const [busyId, setBusyId] = useState<string | null>(null);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const capNum = Number(monthlyCap);
    if (!Number.isFinite(capNum) || capNum <= 0) {
      setError(t("budgets.errors.invalidCap"));
      return;
    }
    const scopeKey =
      scopeType === "user"
        ? ""
        : scopeType === "project"
          ? projectKey.trim()
          : modelKey.trim();
    if (scopeType !== "user" && !scopeKey) {
      setError(t("budgets.errors.missingTarget"));
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/budgets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scopeType, scopeKey, monthlyCapUsd: capNum, enabled: true })
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(data?.error ?? t("budgets.errors.saveFailed"));
        return;
      }
      router.refresh();
    } catch {
      setError(t("budgets.errors.saveFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSaveCap(id: string) {
    setError(null);
    const capNum = Number(editCap);
    if (!Number.isFinite(capNum) || capNum <= 0) {
      setError(t("budgets.errors.invalidCap"));
      return;
    }
    setBusyId(id);
    try {
      const res = await fetch(`/api/budgets/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ monthlyCapUsd: capNum })
      });
      if (!res.ok) {
        setError(t("budgets.errors.saveFailed"));
        return;
      }
      setEditingId(null);
      router.refresh();
    } catch {
      setError(t("budgets.errors.saveFailed"));
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggle(item: BudgetStatus) {
    setError(null);
    setBusyId(item.id);
    try {
      const res = await fetch(`/api/budgets/${item.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !item.enabled })
      });
      if (!res.ok) {
        setError(t("budgets.errors.saveFailed"));
        return;
      }
      router.refresh();
    } catch {
      setError(t("budgets.errors.saveFailed"));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(id: string) {
    setError(null);
    setBusyId(id);
    try {
      const res = await fetch(`/api/budgets/${id}`, { method: "DELETE" });
      if (!res.ok) {
        setError(t("budgets.errors.deleteFailed"));
        return;
      }
      router.refresh();
    } catch {
      setError(t("budgets.errors.deleteFailed"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-5">
      <Card extra="p-6">
        <h2 className="text-base font-bold text-navy-700 dark:text-white">
          {t("budgets.form.title")}
        </h2>
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          {t("budgets.form.hint")}
        </p>

        <form onSubmit={handleCreate} className="mt-4 grid grid-cols-12 gap-3 items-end">
          <div className="col-span-12 sm:col-span-3">
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">
              {t("budgets.form.scopeType")}
            </label>
            <select
              value={scopeType}
              onChange={(e) => setScopeType(e.target.value as BudgetScopeType)}
              className="mt-1 w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
            >
              <option value="user">{t("budgets.scope.user")}</option>
              <option value="project">{t("budgets.scope.project")}</option>
              <option value="model">{t("budgets.scope.model")}</option>
            </select>
          </div>

          {scopeType === "project" ? (
            <div className="col-span-12 sm:col-span-4">
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                {t("budgets.form.projectTarget")}
              </label>
              <select
                value={projectKey}
                onChange={(e) => setProjectKey(e.target.value)}
                className="mt-1 w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
              >
                {projects.length === 0 ? (
                  <option value="">{t("budgets.form.noProjects")}</option>
                ) : (
                  projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))
                )}
              </select>
            </div>
          ) : null}

          {scopeType === "model" ? (
            <div className="col-span-12 sm:col-span-4">
              <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                {t("budgets.form.modelTarget")}
              </label>
              <input
                type="text"
                list="budget-model-options"
                value={modelKey}
                onChange={(e) => setModelKey(e.target.value)}
                placeholder="claude-sonnet-4-6"
                className="mt-1 w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
              />
              <datalist id="budget-model-options">
                {models.map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>
          ) : null}

          <div className={`col-span-12 ${scopeType === "user" ? "sm:col-span-6" : "sm:col-span-3"}`}>
            <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">
              {t("budgets.form.monthlyCap")}
            </label>
            <input
              type="number"
              min="0.01"
              max="1000000"
              step="0.01"
              value={monthlyCap}
              onChange={(e) => setMonthlyCap(e.target.value)}
              className="mt-1 w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
            />
          </div>

          <div className="col-span-12 sm:col-span-2">
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-brand-500 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-brand-600 disabled:opacity-50"
            >
              <MdAdd className="h-4 w-4" />
              {t("budgets.form.save")}
            </button>
          </div>
        </form>

        {error ? (
          <p className="mt-3 text-xs font-medium text-red-600 dark:text-red-400">{error}</p>
        ) : null}
      </Card>

      {initialBudgets.length === 0 ? (
        <Card extra="p-8 text-center">
          <p className="text-sm font-medium text-navy-700 dark:text-white">
            {t("budgets.emptyTitle")}
          </p>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {t("budgets.emptyBody")}
          </p>
        </Card>
      ) : (
        <div className="space-y-3">
          {initialBudgets.map((item) => {
            const style = LEVEL_STYLES[item.level];
            const percent = Math.round(item.ratio * 100);
            const barWidth = Math.min(100, Math.max(0, Math.round(item.ratio * 100)));
            const targetName =
              item.scopeType === "user"
                ? t("budgets.scope.userGlobal")
                : item.scopeLabel || item.scopeKey;
            const isEditing = editingId === item.id;
            const isBusy = busyId === item.id;

            return (
              <Card
                key={item.id}
                extra={`p-5 ${item.enabled ? style.cardBorder : "opacity-60"}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-700 dark:bg-white/10 dark:text-gray-300">
                        {t(`budgets.scope.${item.scopeType}`)}
                      </span>
                      <span className="truncate text-base font-bold text-navy-700 dark:text-white">
                        {targetName}
                      </span>
                      <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${style.badge}`}>
                        {t(`budgets.level.${item.level}`)} · {percent}%
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      {t("budgets.estimatedSpend", {
                        spent: formatUsd(item.spentUsd),
                        cap: formatUsd(item.monthlyCapUsd)
                      })}
                    </p>
                    {item.unpricedTokens > 0 ? (
                      <p className="mt-1 inline-flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
                        <MdWarningAmber className="h-3.5 w-3.5" />
                        {t("budgets.unpricedWarning", {
                          tokens: formatTokens(item.unpricedTokens)
                        })}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {isEditing ? (
                      <>
                        <input
                          type="number"
                          min="0.01"
                          max="1000000"
                          step="0.01"
                          value={editCap}
                          onChange={(e) => setEditCap(e.target.value)}
                          className="w-28 rounded-xl border border-gray-200 bg-white px-2.5 py-1 text-sm text-navy-700 dark:border-white/10 dark:bg-navy-900 dark:text-white"
                        />
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleSaveCap(item.id)}
                          className="rounded-xl bg-brand-500 px-3 py-1 text-xs font-semibold text-white hover:bg-brand-600 disabled:opacity-50"
                        >
                          {t("budgets.actions.save")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="rounded-xl border border-gray-200 px-3 py-1 text-xs font-medium text-gray-600 dark:border-white/10 dark:text-gray-300"
                        >
                          {t("budgets.actions.cancel")}
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setEditingId(item.id);
                            setEditCap(String(item.monthlyCapUsd));
                          }}
                          className="inline-flex items-center gap-1 rounded-xl border border-gray-200 px-3 py-1 text-xs font-medium text-navy-700 hover:bg-gray-50 dark:border-white/10 dark:text-white dark:hover:bg-white/5"
                        >
                          <MdEdit className="h-3.5 w-3.5" />
                          {t("budgets.actions.edit")}
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleToggle(item)}
                          className="rounded-xl border border-gray-200 px-3 py-1 text-xs font-medium text-gray-600 hover:bg-gray-50 dark:border-white/10 dark:text-gray-300 dark:hover:bg-white/5"
                        >
                          {item.enabled ? t("budgets.actions.disable") : t("budgets.actions.enable")}
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleDelete(item.id)}
                          className="inline-flex items-center gap-1 rounded-xl border border-red-200 px-3 py-1 text-xs font-medium text-red-600 hover:bg-red-50 dark:border-red-500/30 dark:text-red-400 dark:hover:bg-red-500/10"
                        >
                          <MdDeleteOutline className="h-3.5 w-3.5" />
                          {t("budgets.actions.delete")}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-gray-100 dark:bg-white/10">
                  <div
                    className={`h-full rounded-full transition-all ${style.bar}`}
                    style={{ width: `${barWidth}%` }}
                  />
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
