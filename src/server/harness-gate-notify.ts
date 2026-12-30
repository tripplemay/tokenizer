import { prisma } from "@/server/db";

// BL-GATE-INBOX F002 & BL-MODE-INTENT-DELIVERY F003：控制台邮件通知。
// 铁则 fail-open——通知是旁路不是闸门：key 未配 / 收件人为空 / 发送失败一律静默收场，
// 绝不影响 report 或 relay 通道的 200。恰一次语义靠 notifiedAt 的 claim 式 updateMany
// （原子计数 1 才发送）；发送失败复位 null 由后续重试自然补发；re-raise 在 report 路由复位。

const RESEND_ENDPOINT = "https://api.resend.com/emails";

export type GateEmailInput = {
  projectName: string;
  repoKey: string;
  kind: string;
  batch: string;
  fromStatus: string | null;
  toStatus: string | null;
  detail: string;
  raisedAt: Date;
  consoleUrl: string;
};

export type FailedModeIntentEmailInput = {
  projectName: string;
  repoKey: string;
  intentId: string;
  profile: string | null;
  failureCode: string;
  failureDetail: string | null;
  failedAt: Date;
  consoleUrl: string;
};

/** 纯函数：闸门邮件主题与正文（时间恒 UTC ISO——测试快照钉住） */
export function renderGateEmail(input: GateEmailInput): { subject: string; text: string } {
  const transition =
    input.fromStatus || input.toStatus ? `${input.fromStatus ?? "?"} → ${input.toStatus ?? "?"}` : null;
  const subject = `[tokenizer] 待批闸门：${input.projectName} · ${input.kind}${input.batch ? ` · ${input.batch}` : ""}`;
  const lines = [
    `项目：${input.projectName}（${input.repoKey}）`,
    `类型：${input.kind}`,
    input.batch ? `批次：${input.batch}` : null,
    transition ? `流转：${transition}` : null,
    `举起时间：${input.raisedAt.toISOString()} (UTC)`,
    "",
    input.detail,
    "",
    `前往批准：${input.consoleUrl}`
  ].filter((line): line is string => line !== null);
  return { subject, text: lines.join("\n") };
}

/** 纯函数：mode intent failed 终态邮件主题与正文（时间恒 UTC ISO，不含密钥或本机路径） */
export function renderFailedModeIntentEmail(input: FailedModeIntentEmailInput): { subject: string; text: string } {
  const subject = `[tokenizer] 模式意图投递失败：${input.projectName} · ${input.failureCode}`;
  const lines = [
    `项目：${input.projectName}（${input.repoKey}）`,
    `意图 ID：${input.intentId}`,
    input.profile ? `目标模式：${input.profile}` : null,
    `失败原因：${input.failureCode}`,
    input.failureDetail ? `失败详情：${input.failureDetail}` : null,
    `失败时间：${input.failedAt.toISOString()} (UTC)`,
    "",
    `查看详情：${input.consoleUrl}`
  ].filter((line): line is string => line !== null);
  return { subject, text: lines.join("\n") };
}

/** 从环境与请求推导控制台链接（NEXT_PUBLIC_APP_URL 优先，回落 request origin） */
export function consoleUrlFrom(requestOrigin: string): string {
  const base = process.env.NEXT_PUBLIC_APP_URL || requestOrigin;
  return `${base.replace(/\/+$/, "")}/harness`;
}

async function sendResendEmail(params: {
  apiKey: string;
  to: string;
  subject: string;
  text: string;
}): Promise<void> {
  const from = process.env.AUTH_EMAIL_FROM ?? "no-reply@token.vpanel.cc";
  const response = await fetch(RESEND_ENDPOINT, {
    method: "POST",
    headers: { authorization: `Bearer ${params.apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ from, to: [params.to], subject: params.subject, text: params.text }),
    // Resend 正常响应 <1s；8s 只拦连接挂起，防止 undici 默认超时拖慢整个请求。
    // 超时抛 TimeoutError 走下方 catch 复位 claim 重试。
    signal: AbortSignal.timeout(8_000)
  });
  if (!response.ok) throw new Error(`resend ${response.status}`);
}

function modeIntentProfile(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const desired = (payload as Record<string, unknown>).desired;
  if (typeof desired !== "object" || desired === null || Array.isArray(desired)) return null;
  const execution = (desired as Record<string, unknown>).execution;
  if (typeof execution !== "object" || execution === null || Array.isArray(execution)) return null;
  const profile = (execution as Record<string, unknown>).profile;
  return typeof profile === "string" && profile.length > 0 && profile.length <= 32 ? profile : null;
}

/**
 * 对一个 harness 项目当前未通知的闸门尝试发送通知。
 * 任何失败路径都吞掉并复位 claim；永不 throw。
 */
export async function notifyPendingGate(scope: {
  userId: string;
  harnessProjectId: string;
  gateId: string;
  requestOrigin: string;
}): Promise<void> {
  try {
    const apiKey = process.env.AUTH_RESEND_KEY;
    if (!apiKey) return;

    const gate = await prisma.harnessGate.findFirst({
      where: {
        userId: scope.userId,
        harnessProjectId: scope.harnessProjectId,
        gateId: scope.gateId,
        notifiedAt: null,
        consumedAt: null,
        decisionAction: null
      },
      select: {
        id: true,
        kind: true,
        batch: true,
        fromStatus: true,
        toStatus: true,
        detail: true,
        raisedAt: true,
        harnessProject: { select: { name: true, repoKey: true } },
        user: { select: { email: true } }
      }
    });
    if (!gate || !gate.user.email) return;

    // claim：原子标记，计数不为 1 说明并发上报已抢先，安静退出
    const claimed = await prisma.harnessGate.updateMany({
      where: { id: gate.id, notifiedAt: null },
      data: { notifiedAt: new Date() }
    });
    if (claimed.count !== 1) return;

    const { subject, text } = renderGateEmail({
      projectName: gate.harnessProject.name,
      repoKey: gate.harnessProject.repoKey,
      kind: gate.kind,
      batch: gate.batch,
      fromStatus: gate.fromStatus,
      toStatus: gate.toStatus,
      detail: gate.detail,
      raisedAt: gate.raisedAt,
      consoleUrl: consoleUrlFrom(scope.requestOrigin)
    });

    await sendResendEmail({ apiKey, to: gate.user.email, subject, text });
  } catch {
    // 发送失败复位 claim，下一轮 report 自然重试；复位自身失败也吞掉（fail-open 到底）
    try {
      await prisma.harnessGate.updateMany({
        where: {
          userId: scope.userId,
          harnessProjectId: scope.harnessProjectId,
          gateId: scope.gateId,
          consumedAt: null,
          decisionAction: null
        },
        data: { notifiedAt: null }
      });
    } catch {
      /* fail-open */
    }
  }
}

/**
 * 复用闸门邮件通道对进入 failed 终态的 mode intent 通知签发人（同一 user.email 语义）。
 * 任何失败路径都吞掉，且仅在已 claim 后发送失败时复位 notifiedAt；永不 throw。
 */
export async function notifyFailedModeIntent(scope: {
  userId: string;
  harnessProjectId: string;
  intentId: string;
  requestOrigin: string;
}): Promise<void> {
  let claimedId: string | null = null;
  try {
    const apiKey = process.env.AUTH_RESEND_KEY;
    if (!apiKey) return;

    const intent = await prisma.harnessModeIntent.findFirst({
      where: {
        userId: scope.userId,
        harnessProjectId: scope.harnessProjectId,
        intentId: scope.intentId,
        status: "failed",
        notifiedAt: null
      },
      select: {
        id: true,
        intentId: true,
        payload: true,
        failureCode: true,
        failureDetail: true,
        failedAt: true,
        harnessProject: { select: { id: true, name: true, repoKey: true } },
        user: { select: { email: true } }
      }
    });
    if (!intent || !intent.user.email) return;

    const claimed = await prisma.harnessModeIntent.updateMany({
      where: { id: intent.id, status: "failed", notifiedAt: null },
      data: { notifiedAt: new Date() }
    });
    if (claimed.count !== 1) return;
    claimedId = intent.id;

    const { subject, text } = renderFailedModeIntentEmail({
      projectName: intent.harnessProject.name,
      repoKey: intent.harnessProject.repoKey,
      intentId: intent.intentId,
      profile: modeIntentProfile(intent.payload),
      failureCode: intent.failureCode ?? "unknown",
      failureDetail: intent.failureDetail ?? null,
      failedAt: intent.failedAt ?? new Date(),
      consoleUrl: `${consoleUrlFrom(scope.requestOrigin)}/${intent.harnessProject.id}`
    });

    await sendResendEmail({ apiKey, to: intent.user.email, subject, text });
  } catch {
    if (claimedId === null) return;
    try {
      await prisma.harnessModeIntent.updateMany({
        where: { id: claimedId, status: "failed" },
        data: { notifiedAt: null }
      });
    } catch {
      /* fail-open */
    }
  }
}
