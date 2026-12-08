import { getTranslations } from "next-intl/server";
import { MdRocketLaunch } from "react-icons/md";
import Card from "@/components/card";
import { EnrollFlowCard } from "./enroll-flow-card";

// Replaces the empty home dashboard for a fresh account. Gives the user
// somewhere to land instead of a wall of zeros, and a single button that
// kicks off the entire connect-your-first-machine flow inline.
export async function OnboardingCard() {
  const t = await getTranslations("onboarding");
  return (
    <Card extra="overflow-hidden p-0">
      <div className="relative border-b border-gray-200 bg-gradient-to-br from-brand-500/10 via-white to-brand-500/5 px-8 py-8 dark:border-white/10 dark:from-brand-500/20 dark:via-navy-800 dark:to-brand-500/5">
        <div className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full bg-brand-500/15 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-20 -left-12 h-48 w-48 rounded-full bg-brand-500/10 blur-3xl" />
        <div className="relative flex items-start gap-4">
          <span className="rounded-2xl bg-brand-500/15 p-3 text-brand-500">
            <MdRocketLaunch className="h-7 w-7" />
          </span>
          <div className="flex-1">
            <h2 className="text-2xl font-bold text-navy-700 dark:text-white">{t("title")}</h2>
            <p className="mt-2 max-w-2xl text-sm text-gray-600 dark:text-gray-400">
              {t("description")}
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 px-8 py-6 lg:grid-cols-[1fr_2fr]">
        <ol className="space-y-3 text-sm">
          <Step n={1} title={t("step1Title")} desc={t("step1Desc")} />
          <Step n={2} title={t("step2Title")} desc={t("step2Desc")} />
          <Step n={3} title={t("step3Title")} desc={t("step3Desc")} />
        </ol>
        <div>
          <EnrollFlowCard />
        </div>
      </div>
    </Card>
  );
}

function Step({ n, title, desc }: { n: number; title: string; desc: string }) {
  return (
    <li className="flex items-start gap-3">
      <span className="mt-0.5 inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-brand-500/10 text-xs font-bold text-brand-500">
        {n}
      </span>
      <div className="min-w-0">
        <div className="font-medium text-navy-700 dark:text-white">{title}</div>
        <div className="text-xs text-gray-500 dark:text-gray-400">{desc}</div>
      </div>
    </li>
  );
}
