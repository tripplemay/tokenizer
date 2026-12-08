import { getTranslations } from "next-intl/server";
import { MdAccountBalanceWallet } from "react-icons/md";
import { requireSession } from "@/server/auth-session";
import { getBudgetStatuses } from "@/server/budgets";
import { prisma } from "@/server/db";
import { getEffectivePrices } from "@/server/model-prices";
import { getUserTimezone } from "@/server/timezone";
import { normalizeModelKey } from "@/shared/model-pricing";
import { BudgetManager } from "./budget-manager";

export const dynamic = "force-dynamic";

export default async function BudgetsPage() {
  const session = await requireSession("/budgets");
  const userId = session.user.id;

  const [t, budgets, projects, observedModels, prices, tz] = await Promise.all([
    getTranslations(),
    getBudgetStatuses(userId, { includeDisabled: true }),
    prisma.project.findMany({
      where: { userId },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
      take: 500
    }),
    prisma.usageEvent.findMany({
      where: { userId, model: { not: null } },
      distinct: ["model"],
      select: { model: true },
      take: 200
    }),
    getEffectivePrices(),
    getUserTimezone(userId)
  ]);

  const modelSet = new Set<string>(Object.keys(prices));
  for (const row of observedModels) {
    const key = normalizeModelKey(row.model);
    if (key) modelSet.add(key);
  }
  const models = Array.from(modelSet).sort();

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-bold text-navy-700 dark:text-white">
            <MdAccountBalanceWallet className="h-6 w-6 text-brand-500" />
            {t("budgets.title")}
          </h1>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {t("budgets.subtitle", { tz })}
          </p>
        </div>
      </div>

      <BudgetManager initialBudgets={budgets} projects={projects} models={models} />
    </div>
  );
}
