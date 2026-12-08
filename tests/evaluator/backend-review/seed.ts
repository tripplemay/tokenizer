/**
 * BL-BACKEND-REVIEW deterministic synthetic seed (evaluator-only, scratch DB).
 *
 * Run:
 *   DATABASE_URL=postgresql://review:review@127.0.0.1:55460/backend_review \
 *     npx tsx tests/evaluator/backend-review/seed.ts
 *
 * - Refuses to run unless DATABASE_URL points at the scratch review DB
 *   (127.0.0.1:55460/backend_review) — never at dev/prod.
 * - TRUNCATEs every business table first, then re-seeds from a fixed PRNG.
 *   The time axis is anchored to SEED_ANCHOR (ISO, default = now floored to
 *   the UTC hour) so "last N days" queries hit data; everything else is
 *   byte-for-byte deterministic for a given anchor.
 * - All seeded ids carry a `seed` marker (users `review-seed-*`, devices
 *   `seed-dev-*`, projects `seed-prj-*`, harness `seed-hp-*`, ...). Probes that
 *   write must use their own `review-<slice>-<random>` ids and clean up.
 * - Writes a manifest (anchor + per-table counts + key ids) next to this file:
 *   tests/evaluator/backend-review/seed-manifest.json
 */
import { writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Prisma, PrismaClient } from "@prisma/client";
import { MODEL_PRICES, normalizeModelKey } from "../../../src/shared/model-pricing";

const DB_URL = process.env.DATABASE_URL ?? "";
if (!/127\.0\.0\.1:55460\/backend_review/.test(DB_URL)) {
  console.error("refusing to seed: DATABASE_URL must point at 127.0.0.1:55460/backend_review");
  process.exit(2);
}

const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });

// ---------------------------------------------------------------- PRNG ----
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(0x7e57_5eed);
const ri = (min: number, max: number) => Math.floor(min + rand() * (max - min + 1));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
function weighted<T>(entries: ReadonlyArray<readonly [T, number]>): T {
  const total = entries.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [v, w] of entries) {
    r -= w;
    if (r <= 0) return v;
  }
  return entries[entries.length - 1][0];
}
/** log-normal-ish integer around `median` with spread factor `sigma` (natural log). */
function logn(median: number, sigma: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  // Box-Muller
  const u = Math.max(rand(), 1e-12);
  const v = rand();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return Math.max(min, Math.min(max, Math.round(median * Math.exp(sigma * z))));
}
const hex = (n: number) => {
  let s = "";
  while (s.length < n) s += Math.floor(rand() * 16).toString(16);
  return s;
};
const b36 = (n: number) => {
  const chars = "0123456789abcdefghijklmnopqrstuvwxyz";
  let s = "";
  while (s.length < n) s += chars[Math.floor(rand() * 36)];
  return s;
};
const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[ri(0, 3)]}${hex(3)}-${hex(12)}`;
let cuidCounter = 0;
/** cuid-shaped, time-ordered, deterministic id */
function cuid(at: Date) {
  cuidCounter = (cuidCounter + 1) % 1679616;
  return `c${at.getTime().toString(36).padStart(8, "0")}${cuidCounter.toString(36).padStart(4, "0")}${b36(12)}`;
}

// ---------------------------------------------------------------- time ----
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIN = 60_000;
const anchor = process.env.SEED_ANCHOR
  ? new Date(process.env.SEED_ANCHOR)
  : new Date(Math.floor(Date.now() / HOUR) * HOUR);
const DAYS = 180;
const start = new Date(anchor.getTime() - DAYS * DAY);

// ------------------------------------------------------------ fixtures ----
type UserSpec = {
  id: string;
  email: string;
  name: string;
  role: string;
  timezone: string | null;
  tzOffsetH: number;
  events: number;
  devices: { id: string; name: string; hostname: string; platform: string; share: number; home: string }[];
  projects: number;
  sources: ReadonlyArray<readonly [string, number]>;
};

const USERS: UserSpec[] = [
  {
    id: "review-seed-heavy",
    email: "heavy@seed.review.invalid",
    name: "Seed Heavy",
    role: "admin",
    timezone: "Asia/Bangkok",
    tzOffsetH: 7,
    events: 480_000,
    devices: [
      { id: "seed-dev-heavy-mbp", name: "heavy-mbp", hostname: "heavy-mbp.local", platform: "darwin", share: 0.6, home: "/Users/heavy" },
      { id: "seed-dev-heavy-wsl", name: "heavy-wsl", hostname: "HEAVY-PC", platform: "linux", share: 0.25, home: "/home/heavy" },
      { id: "seed-dev-heavy-srv", name: "heavy-srv", hostname: "build-01", platform: "linux", share: 0.15, home: "/srv/heavy" }
    ],
    projects: 100,
    sources: [
      ["claude-code", 45],
      ["codex", 25],
      ["opencode", 8],
      ["cursor", 7],
      ["kimicode", 5],
      ["grok-build", 4],
      ["antigravity", 4],
      ["aider", 2]
    ]
  },
  ...[
    { n: 1, tz: "America/Los_Angeles", off: -8, platform: "darwin", home: "/Users/light1" },
    { n: 2, tz: "Europe/Berlin", off: 1, platform: "win32", home: "C:\\Users\\light2" },
    { n: 3, tz: null, off: 0, platform: "linux", home: "/home/light3" }
  ].map(
    (l): UserSpec => ({
      id: `review-seed-light-${l.n}`,
      email: `light${l.n}@seed.review.invalid`,
      name: `Seed Light ${l.n}`,
      role: "user",
      timezone: l.tz,
      tzOffsetH: l.off,
      events: 7_000,
      devices: [
        { id: `seed-dev-light-${l.n}`, name: `light${l.n}-laptop`, hostname: `light${l.n}-laptop`, platform: l.platform, share: 1, home: l.home }
      ],
      projects: 10,
      sources:
        l.n === 1
          ? [["claude-code", 70], ["codex", 30]]
          : l.n === 2
            ? [["codex", 50], ["cursor", 30], ["aider", 20]]
            : [["opencode", 40], ["kimicode", 30], ["grok-build", 20], ["antigravity", 10]]
    })
  )
];

const MODELS_BY_SOURCE: Record<string, ReadonlyArray<readonly [string, number]>> = {
  "claude-code": [
    ["claude-opus-4-8", 40],
    ["claude-sonnet-4-6", 22],
    ["claude-haiku-4-5", 15],
    ["claude-fable-5", 10],
    ["claude-opus-4-7", 8],
    ["claude-sonnet-4-6-20260815", 5]
  ],
  codex: [
    ["gpt-5.5", 35],
    ["gpt-5.4", 25],
    ["gpt-5.3-codex", 20],
    ["gpt-5.4-mini", 12],
    ["gpt-5.1-codex-mini", 5],
    ["gpt-5.6-codex-preview", 3] // unpriced
  ],
  opencode: [
    ["deepseek-v4-pro", 30],
    ["glm-5", 20],
    ["minimax-m2.5-free", 15],
    ["deepseek-v4-flash-free", 10],
    ["qwen3-coder-plus", 15], // unpriced
    ["glm-4.7", 10]
  ],
  aider: [
    ["claude-sonnet-4-6", 50],
    ["gpt-5.2", 30],
    ["openrouter/mistralai/devstral-medium-2", 20] // unpriced
  ],
  kimicode: [
    ["kimi-for-coding", 80],
    ["kimi-k3-preview", 20] // unpriced
  ],
  antigravity: [
    ["gemini-3.1-pro-preview", 60],
    ["gemini-3.5-flash-exp", 25], // unpriced
    ["claude-sonnet-4-6", 15]
  ],
  "grok-build": [
    ["grok-build-0.1", 60],
    ["grok-4.7", 25],
    ["grok-code-fast-1", 15]
  ],
  cursor: [
    ["composer-2", 40], // unpriced
    ["claude-opus-4-8", 25],
    ["gpt-5.4", 20],
    ["grok-4.6", 15]
  ]
};

// ------------------------------------------------------------- helpers ----
const counts: Record<string, number> = {};
const bump = (table: string, n: number) => (counts[table] = (counts[table] ?? 0) + n);

async function insertChunks<T>(table: string, rows: T[], insert: (chunk: T[]) => Promise<unknown>, size = 1000, parallel = 4) {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += size) chunks.push(rows.slice(i, i + size));
  for (let i = 0; i < chunks.length; i += parallel) {
    await Promise.all(chunks.slice(i, i + parallel).map((c) => insert(c)));
  }
  bump(table, rows.length);
}

const TABLES = [
  "HarnessDispatchRun",
  "HarnessModeIntent",
  "HarnessGate",
  "HarnessBatchArchive",
  "HarnessTransition",
  "HarnessProject",
  "QuotaSnapshot",
  "UsageEvent",
  "CollectorState",
  "DeviceToken",
  "EnrollmentToken",
  "Device",
  "Project",
  "ModelPrice",
  "Session",
  "Account",
  "VerificationToken",
  "User"
];

// ---------------------------------------------------------------- main ----
type ProjectRow = Prisma.ProjectCreateManyInput & { id: string; weight: number };

async function main() {
  const t0 = Date.now();
  console.log(`[seed] anchor=${anchor.toISOString()} window=${start.toISOString()}..${anchor.toISOString()}`);
  await prisma.$executeRawUnsafe(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(", ")} CASCADE`);

  // ---- users / auth tables
  await prisma.user.createMany({
    data: USERS.map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
      quotaTier: u.role === "admin" ? "pro" : "free",
      timezone: u.timezone,
      createdAt: new Date(start.getTime() - 10 * DAY),
      updatedAt: new Date(anchor.getTime() - DAY)
    }))
  });
  bump("User", USERS.length);
  await prisma.account.createMany({
    data: USERS.map((u, i) => ({
      id: `seed-acct-${i}`,
      userId: u.id,
      type: "oidc",
      provider: "github",
      providerAccountId: String(100000 + i),
      token_type: "bearer",
      scope: "read:user user:email"
    }))
  });
  bump("Account", USERS.length);
  // Fake, non-secret session rows (random hex; not usable against any real deployment).
  const sessions = USERS.flatMap((u, i) =>
    Array.from({ length: i === 0 ? 6 : 2 }, (_, k) => ({
      id: `seed-sess-${i}-${k}`,
      sessionToken: `seed-${hex(48)}`,
      userId: u.id,
      expires: new Date(anchor.getTime() + (k % 2 === 0 ? 20 : -5) * DAY)
    }))
  );
  await prisma.session.createMany({ data: sessions });
  bump("Session", sessions.length);
  await prisma.verificationToken.createMany({
    data: Array.from({ length: 4 }, (_, i) => ({
      identifier: USERS[i].email,
      token: `seed-vt-${hex(32)}`,
      expires: new Date(anchor.getTime() + (i - 2) * HOUR)
    }))
  });
  bump("VerificationToken", 4);

  // ---- devices + tokens
  const deviceRows: Prisma.DeviceCreateManyInput[] = [];
  const harnessSyncRows: Prisma.HarnessDeviceSyncCreateManyInput[] = [];
  const tokenRows: Prisma.DeviceTokenCreateManyInput[] = [];
  const enrollRows: Prisma.EnrollmentTokenCreateManyInput[] = [];
  for (const u of USERS) {
    u.devices.forEach((d, di) => {
      const created = new Date(start.getTime() - (5 - di) * DAY);
      const stale = d.id === "seed-dev-heavy-srv";
      const lastSeen = new Date(anchor.getTime() - (stale ? 9 * DAY : ri(1, 30) * MIN));
      deviceRows.push({
        id: d.id,
        userId: u.id,
        name: d.name,
        hostname: d.hostname,
        platform: d.platform,
        metadata: { arch: d.platform === "darwin" ? "arm64" : "x64", node: "v20.18.1", home: d.home },
        createdAt: created,
        lastSeenAt: lastSeen,
        lastSyncAt: lastSeen,
        agentVersion: stale ? "1.4.2" : "1.6.0",
        agentReleaseVersion: stale ? "1.4.2" : "1.6.0",
        agentFeatureVersion: stale ? 9 : 14,
        reporterTokenPrefix: `dtok_${b36(11)}`,
        reportedAt: lastSeen,
        queueDepth: stale ? 4210 : ri(0, 3),
        lastError: stale ? "fetch failed: ECONNRESET" : null,
        lastErrorAt: stale ? new Date(lastSeen.getTime() - HOUR) : null,
        lastSyncStatus: stale ? "error" : "ok"
      });
      if (u.id === USERS[0].id) {
        harnessSyncRows.push({
          deviceId: d.id,
          userId: u.id,
          attemptedAt: lastSeen,
          status: "ok",
          diagnostics: { repos: 4, lastTickMs: ri(80, 900), relay: "ok" }
        });
      }
      // one active token per device, plus revoked history on the heavy devices
      const nTokens = u.id === USERS[0].id ? 3 : 1;
      for (let k = 0; k < nTokens; k++) {
        const active = k === nTokens - 1;
        tokenRows.push({
          id: `seed-dtok-${d.id}-${k}`,
          userId: u.id,
          deviceId: d.id,
          tokenHash: createHash("sha256").update(`seed-dtok-${d.id}-${k}`).digest("hex"),
          prefix: `dtok_${b36(11)}`,
          metadata: { enrolledVia: "enroll", agentVersion: active ? "1.6.0" : "1.2.0" },
          createdAt: new Date(created.getTime() + k * 40 * DAY),
          lastUsedAt: active ? lastSeen : new Date(created.getTime() + (k + 1) * 40 * DAY - HOUR),
          revokedAt: active ? null : new Date(created.getTime() + (k + 1) * 40 * DAY)
        });
      }
    });
    // enrollment tokens: used, expired-unused, active-unused
    for (let k = 0; k < (u.id === USERS[0].id ? 18 : 4); k++) {
      const created = new Date(start.getTime() + ri(0, DAYS - 1) * DAY + ri(0, 23) * HOUR);
      const kind = k % 3; // 0 used, 1 expired, 2 active
      const usedBy = kind === 0 ? u.devices[k % u.devices.length].id : null;
      enrollRows.push({
        id: `seed-enroll-${u.id}-${k}`,
        userId: u.id,
        label: kind === 0 ? `enroll ${u.devices[k % u.devices.length].name}` : null,
        tokenHash: createHash("sha256").update(`seed-enroll-${u.id}-${k}`).digest("hex"),
        prefix: `enroll_${b36(9)}`,
        expiresAt: kind === 2 ? new Date(anchor.getTime() + ri(1, 23) * HOUR) : new Date(created.getTime() + DAY),
        usedAt: kind === 0 ? new Date(created.getTime() + ri(1, 50) * MIN) : null,
        usedById: usedBy,
        metadata: kind === 0 ? { hostname: u.devices[k % u.devices.length].hostname } : Prisma.JsonNull,
        createdAt: kind === 2 ? new Date(anchor.getTime() - ri(1, 60) * MIN) : created
      });
    }
  }
  await prisma.device.createMany({ data: deviceRows });
  bump("Device", deviceRows.length);
  if (harnessSyncRows.length > 0) {
    await prisma.harnessDeviceSync.createMany({ data: harnessSyncRows });
    bump("HarnessDeviceSync", harnessSyncRows.length);
  }
  await prisma.deviceToken.createMany({ data: tokenRows });
  bump("DeviceToken", tokenRows.length);
  await prisma.enrollmentToken.createMany({ data: enrollRows });
  bump("EnrollmentToken", enrollRows.length);

  // ---- projects (mix of repoKey / workspacePath-only / name-only)
  const projectsByUser = new Map<string, ProjectRow[]>();
  let pIdx = 0;
  for (const u of USERS) {
    const rows: ProjectRow[] = [];
    const home = u.devices[0].home;
    const win = u.devices[0].platform === "win32";
    const sep = win ? "\\" : "/";
    for (let i = 0; i < u.projects; i++) {
      const created = new Date(start.getTime() + Math.floor((i / u.projects) * 120) * DAY);
      const kind = i < u.projects * 0.55 ? "repo" : i < u.projects * 0.85 ? "path" : "name";
      const slug = kind === "repo" ? `repo-${String(i).padStart(3, "0")}` : kind === "path" ? `scratch-${i}` : `notes-${i}`;
      const owner = i % 5 === 0 ? "seedcorp" : "seeddev";
      const repoKey = kind === "repo" ? (i % 11 === 0 ? `gitlab.com/${owner}/${u.id.slice(-7)}/${slug}` : `github.com/${owner}/${u.id.slice(-7)}-${slug}`) : null;
      const name = kind === "repo" ? repoKey!.split("/").at(-1)! : kind === "name" ? (i % 4 === 0 ? "Unknown Project" : slug) : slug;
      rows.push({
        id: `seed-prj-${String(pIdx++).padStart(4, "0")}`,
        userId: u.id,
        name,
        workspacePath: kind === "name" ? null : `${home}${sep}${kind === "repo" ? "code" : "scratch"}${sep}${slug}`,
        repoKey,
        repoRemote: repoKey ? `git@${repoKey.split("/")[0]}:${repoKey.split("/").slice(1).join("/")}.git` : null,
        createdAt: created,
        updatedAt: new Date(anchor.getTime() - ri(0, 30) * DAY),
        weight: 1 / Math.pow(i + 1, 1.1)
      });
    }
    // hot projects are not always the lowest index: rotate weights a bit
    for (let i = rows.length - 1; i > 0; i--) {
      if (rand() < 0.3) {
        const j = ri(0, i);
        [rows[i].weight, rows[j].weight] = [rows[j].weight, rows[i].weight];
      }
    }
    projectsByUser.set(u.id, rows);
  }
  const allProjects = [...projectsByUser.values()].flat();
  await prisma.project.createMany({ data: allProjects.map(({ weight: _w, ...p }) => p) });
  bump("Project", allProjects.length);

  // ---- usage events
  // day weights: growth trend x weekday skew; hour weights: diurnal in local tz
  const hourW = [0.3, 0.15, 0.08, 0.05, 0.05, 0.08, 0.2, 0.5, 1.0, 1.6, 2.0, 2.1, 1.5, 1.4, 2.0, 2.2, 2.1, 1.8, 1.2, 1.0, 1.1, 1.2, 0.9, 0.6];
  // Day buckets are aligned to UTC midnight (start is anchor-180d, i.e. NOT midnight);
  // DAYS+1 buckets cover the partial first/last day, rows outside [start, anchor) are dropped.
  const day0 = Math.floor(start.getTime() / DAY) * DAY;
  const dayWeights: number[] = [];
  for (let d = 0; d <= DAYS; d++) {
    const date = new Date(day0 + d * DAY);
    const dow = date.getUTCDay();
    const weekend = dow === 0 || dow === 6;
    dayWeights.push((0.6 + 0.8 * (d / DAYS)) * (weekend ? 0.45 : 1.15) * (0.75 + 0.5 * rand()));
  }
  const dayWeightSum = dayWeights.reduce((a, b) => a + b, 0);

  const sessionState = new Map<string, { id: string; until: number; cum: number[] }>();
  const seqBySource = new Map<string, number>();
  let evBuffer: Prisma.UsageEventCreateManyInput[] = [];
  let inFlight: Promise<unknown>[] = [];
  let evTotal = 0;
  const flush = async (force = false) => {
    while (evBuffer.length >= 1000 || (force && evBuffer.length > 0)) {
      const chunk = evBuffer.splice(0, 1000);
      inFlight.push(prisma.usageEvent.createMany({ data: chunk }));
      if (inFlight.length >= 6) {
        await Promise.all(inFlight);
        inFlight = [];
      }
    }
    if (force) {
      await Promise.all(inFlight);
      inFlight = [];
    }
  };

  const unpricedSeen = new Set<string>();
  for (let d = 0; d <= DAYS; d++) {
    const dayStart = day0 + d * DAY;
    const dayRows: Prisma.UsageEventCreateManyInput[] = [];
    for (const u of USERS) {
      const projects = projectsByUser.get(u.id)!;
      const pw = projects.map((p) => [p, p.weight] as const);
      // light users skip ~35% of days entirely (bursty)
      if (u.events < 50_000 && rand() < 0.35) continue;
      const scale = u.events < 50_000 ? 1 / 0.65 : 1;
      const n = Math.round(((u.events * dayWeights[d]) / dayWeightSum) * scale);
      for (let e = 0; e < n; e++) {
        const localHour = weighted(hourW.map((w, h) => [h, w] as const));
        const utcHour = (((localHour - u.tzOffsetH) % 24) + 24) % 24;
        const occurredAt = new Date(dayStart + utcHour * HOUR + Math.floor(rand() * HOUR));
        if (occurredAt.getTime() >= anchor.getTime() || occurredAt.getTime() < start.getTime()) continue;
        let device = weighted(u.devices.map((dv) => [dv, dv.share] as const));
        // the stale srv device stopped syncing 9 days before the anchor
        if (device.id === "seed-dev-heavy-srv" && occurredAt.getTime() > anchor.getTime() - 9 * DAY) device = u.devices[0];
        const source = weighted(u.sources);
        const project = weighted(pw);
        let model: string | null = weighted(MODELS_BY_SOURCE[source]);
        if (source === "aider" && rand() < 0.05) model = null;
        if (model && !MODEL_PRICES[normalizeModelKey(model) ?? ""]) unpricedSeen.add(model);

        // session continuity: same (device, source, project) within a 90-minute window
        const sKey = `${device.id}|${source}|${project.id}`;
        let sess = sessionState.get(sKey);
        if (!sess || occurredAt.getTime() > sess.until) {
          sess = { id: source === "codex" ? `${occurredAt.toISOString().slice(0, 10)}T-${uuid()}` : uuid(), until: 0, cum: [0, 0, 0, 0, 0] };
          sessionState.set(sKey, sess);
        }
        sess.until = occurredAt.getTime() + 90 * MIN;

        // token magnitudes per source (inputTokens INCLUDES cache read + write)
        let raw = 0, cacheRead = 0, cacheWrite = 0, output = 0, reasoning = 0, eph5 = 0, eph1h = 0, webSearch = 0, webFetch = 0;
        let costUsd: string | null = null;
        let serviceTier: string | null = null;
        switch (source) {
          case "claude-code":
            raw = logn(40, 1.5, 1, 30_000);
            cacheRead = rand() < 0.04 ? 0 : logn(60_000, 0.8, 0, 900_000);
            cacheWrite = rand() < 0.35 ? 0 : logn(2_500, 1.2, 0, 200_000);
            output = logn(450, 1.1, 1, 64_000);
            eph1h = Math.round(cacheWrite * (rand() < 0.7 ? 1 : 0));
            eph5 = cacheWrite - eph1h;
            webSearch = rand() < 0.01 ? ri(1, 3) : 0;
            webFetch = rand() < 0.015 ? ri(1, 2) : 0;
            serviceTier = "standard";
            break;
          case "codex": {
            const input = logn(35_000, 0.9, 500, 1_000_000);
            cacheRead = Math.round(input * (0.6 + 0.35 * rand()));
            raw = input - cacheRead;
            output = logn(700, 1.0, 1, 100_000);
            reasoning = Math.round(output * rand() * 0.6);
            break;
          }
          case "opencode":
            raw = logn(3_000, 1.0, 1, 200_000);
            cacheRead = logn(12_000, 1.0, 0, 400_000);
            cacheWrite = rand() < 0.5 ? 0 : logn(1_500, 1.0, 0, 50_000);
            output = logn(600, 1.0, 1, 50_000);
            reasoning = rand() < 0.3 ? logn(300, 1, 0, 20_000) : 0;
            costUsd = model?.endsWith("-free") ? "0" : ((raw + cacheWrite) * 0.4e-6 + cacheRead * 0.05e-6 + output * 1.2e-6).toFixed(8);
            break;
          case "aider":
            raw = logn(9_000, 0.8, 100, 120_000);
            output = logn(800, 0.9, 1, 16_000);
            costUsd = rand() < 0.9 ? (raw * 3e-6 + output * 15e-6).toFixed(6) : null;
            break;
          case "kimicode":
            raw = logn(6_000, 1.0, 1, 200_000);
            cacheRead = logn(25_000, 0.9, 0, 250_000);
            output = logn(500, 1.0, 1, 32_000);
            break;
          case "antigravity":
            raw = logn(8_000, 1.0, 1, 500_000);
            cacheRead = rand() < 0.4 ? 0 : logn(30_000, 0.9, 0, 800_000);
            output = logn(900, 1.0, 1, 64_000);
            reasoning = logn(400, 1.2, 0, 32_000);
            break;
          case "grok-build":
            raw = logn(5_000, 1.0, 1, 300_000);
            cacheRead = logn(40_000, 0.8, 0, 500_000);
            output = logn(700, 1.0, 1, 40_000);
            reasoning = rand() < 0.5 ? logn(300, 1, 0, 20_000) : 0;
            break;
          case "cursor":
            raw = logn(4_000, 1.1, 1, 300_000);
            cacheRead = logn(45_000, 0.9, 0, 900_000);
            cacheWrite = rand() < 0.6 ? 0 : logn(3_000, 1, 0, 80_000);
            output = logn(800, 1.0, 1, 64_000);
            costUsd = rand() < 0.5 ? ((raw + cacheWrite) * 2e-6 + cacheRead * 0.2e-6 + output * 10e-6).toFixed(8) : null;
            break;
        }
        const inputTokens = raw + cacheRead + cacheWrite;
        const totalTokens = inputTokens + output;
        const seq = (seqBySource.get(source) ?? 0) + 1;
        seqBySource.set(source, seq);
        const lineNo = seq;

        let sourceEventId: string;
        let rawJson: Prisma.InputJsonValue;
        let fallbackFromModel: string | null = null;
        const fallbackToModel: string | null = null;
        switch (source) {
          case "claude-code": {
            const msgId = `msg_01${b36(22)}`;
            sourceEventId = `claude-jsonl:${msgId}:${sess.id}:${lineNo}`;
            if (model === "claude-opus-4-8" && rand() < 0.01) fallbackFromModel = "claude-fable-5";
            rawJson = {
              type: "assistant",
              requestId: `req_011${b36(20)}`,
              message: {
                id: msgId,
                model,
                stop_reason: weighted([["end_turn", 6], ["tool_use", 10], ["max_tokens", 0.1]] as const),
                usage: {
                  input_tokens: raw,
                  cache_read_input_tokens: cacheRead,
                  cache_creation_input_tokens: cacheWrite,
                  output_tokens: output,
                  service_tier: "standard"
                }
              }
            };
            break;
          }
          case "codex": {
            sess.cum[0] += inputTokens;
            sess.cum[1] += cacheRead;
            sess.cum[3] += output;
            sess.cum[4] += reasoning;
            const total = { input_tokens: sess.cum[0], cached_input_tokens: sess.cum[1], output_tokens: sess.cum[3], reasoning_output_tokens: sess.cum[4], total_tokens: sess.cum[0] + sess.cum[3] };
            sourceEventId = ["codex:v2", sess.id, sess.cum[0], sess.cum[1], 0, sess.cum[3], sess.cum[4], sess.cum[0] + sess.cum[3]].join(":");
            rawJson = {
              timestamp: occurredAt.toISOString(),
              type: "event_msg",
              payload: {
                type: "token_count",
                info: {
                  total_token_usage: total,
                  last_token_usage: { input_tokens: inputTokens, cached_input_tokens: cacheRead, output_tokens: output, reasoning_output_tokens: reasoning, total_tokens: totalTokens },
                  model_context_window: 272000
                }
              }
            };
            break;
          }
          case "opencode": {
            const mid = `msg_${b36(24)}`;
            sourceEventId = `opencode:${mid}`;
            rawJson = { messageId: mid, providerID: model?.startsWith("glm") ? "zhipuai" : "opencode", cost: costUsd == null ? null : Number(costUsd), cacheWriteTokens: cacheWrite, reasoningTokens: reasoning };
            break;
          }
          case "aider":
            sourceEventId = `aider:${device.home}/.aider.chat.history.md:${lineNo}`;
            rawJson = { line: `> Tokens: ${(raw / 1000).toFixed(1)}k sent, ${output} received. Cost: $${costUsd ?? "?"} message`, file: ".aider.chat.history.md", model };
            break;
          case "kimicode":
            sourceEventId = `kimicode:${device.home}/.kimi/sessions/${sess.id}/wire.jsonl:${lineNo}:${occurredAt.getTime() / 1000}`;
            rawJson = { time: occurredAt.getTime() / 1000, type: "StatusUpdate", usage: { input_other: raw, input_cache_read: cacheRead, output } };
            break;
          case "antigravity":
            sourceEventId = `antigravity:${sess.id}:${lineNo}:planner`;
            rawJson = { surface: "agent", model, stepIndex: lineNo % 400, usage: { prompt: inputTokens, cached: cacheRead, candidates: output, thoughts: reasoning } };
            break;
          case "grok-build":
            sourceEventId = `grok-build:${sess.id}:turn-${lineNo}:${model ?? "unknown"}`;
            rawJson = { turn: lineNo % 200, model, numTurns: ri(1, 30), usage: { input_tokens: inputTokens, cached_tokens: cacheRead, output_tokens: output } };
            break;
          default:
            sourceEventId = `cursor:${sess.id}:${b36(16)}`;
            rawJson = { kind: "usage", model, cents: costUsd == null ? null : Math.round(Number(costUsd) * 100), maxMode: rand() < 0.1 };
        }
        if (fallbackFromModel) {
          // matching abandoned segment row
          dayRows.push({
            id: cuid(occurredAt),
            userId: u.id,
            deviceId: device.id,
            source,
            sourceEventId: `${sourceEventId}:fallback`,
            projectId: project.id,
            sessionId: sess.id,
            workspacePath: project.workspacePath ?? null,
            localWorkspacePath: project.workspacePath ?? null,
            repoKey: project.repoKey ?? null,
            gitRemote: project.repoRemote ?? null,
            gitBranch: "main",
            model: fallbackFromModel,
            inputTokens: raw + cacheRead,
            cachedInputTokens: cacheRead,
            outputTokens: logn(80, 0.8, 1, 2_000),
            totalTokens: raw + cacheRead + 80,
            fallbackToModel: model,
            occurredAt,
            createdAt: new Date(occurredAt.getTime() + ri(5, 600) * 1000),
            rawJson: { type: "assistant", fallback: true }
          });
        }

        const workspacePath = project.workspacePath
          ? device.home === u.devices[0].home
            ? project.workspacePath
            : project.workspacePath.replace(u.devices[0].home, device.home)
          : null;
        dayRows.push({
          id: cuid(occurredAt),
          userId: u.id,
          deviceId: device.id,
          source,
          sourceEventId,
          projectId: rand() < 0.005 ? null : project.id,
          sessionId: sess.id,
          workspacePath: project.repoKey ? (project.workspacePath ?? null) : workspacePath,
          localWorkspacePath: workspacePath,
          repoKey: project.repoKey ?? null,
          gitRemote: project.repoRemote ?? null,
          gitBranch: project.repoKey ? weighted([["main", 6], ["develop", 1], [`feat/${b36(6)}`, 3]] as const) : null,
          gitCommit: project.repoKey ? hex(40) : null,
          model,
          inputTokens,
          outputTokens: output,
          cachedInputTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          reasoningOutputTokens: reasoning,
          cacheEphemeral5mInputTokens: eph5,
          cacheEphemeral1hInputTokens: eph1h,
          webSearchRequests: webSearch,
          webFetchRequests: webFetch,
          serviceTier,
          totalTokens,
          costUsd,
          fallbackFromModel,
          fallbackToModel,
          occurredAt,
          createdAt: new Date(occurredAt.getTime() + ri(5, 900) * 1000),
          rawJson
        });
      }
    }
    dayRows.sort((a, b) => (a.occurredAt as Date).getTime() - (b.occurredAt as Date).getTime());
    evBuffer.push(...dayRows);
    evTotal += dayRows.length;
    await flush();
    if (d % 30 === 29 || d === DAYS) console.log(`[seed] usage day ${d + 1}/${DAYS + 1} rows=${evTotal} t=${((Date.now() - t0) / 1000).toFixed(0)}s`);
  }
  await flush(true);
  bump("UsageEvent", evTotal);

  // ---- quota snapshots (15-minute cadence)
  const quotaRows: Prisma.QuotaSnapshotCreateManyInput[] = [];
  const TICK = 15 * MIN;
  const ticks = Math.floor((anchor.getTime() - start.getTime()) / TICK);
  type QStream = { userId: string; provider: string; accountKey: string; windowKey: string; device: string; fromTick: number; unit: string; periodH: number; limit?: number };
  const streams: QStream[] = [
    { userId: USERS[0].id, provider: "codex-chatgpt", accountKey: "acct-seed-heavy-primary", windowKey: "rate_limit_primary", device: "seed-dev-heavy-mbp", fromTick: 0, unit: "percent", periodH: 5 },
    { userId: USERS[0].id, provider: "codex-chatgpt", accountKey: "acct-seed-heavy-primary", windowKey: "rate_limit_secondary", device: "seed-dev-heavy-mbp", fromTick: 0, unit: "percent", periodH: 168 },
    { userId: USERS[0].id, provider: "codex-chatgpt", accountKey: "acct-seed-heavy-team", windowKey: "rate_limit_primary", device: "seed-dev-heavy-wsl", fromTick: ticks - 60 * 96, unit: "percent", periodH: 5 },
    { userId: USERS[0].id, provider: "codex-chatgpt", accountKey: "acct-seed-heavy-team", windowKey: "rate_limit_secondary", device: "seed-dev-heavy-wsl", fromTick: ticks - 60 * 96, unit: "percent", periodH: 168 },
    { userId: USERS[0].id, provider: "cursor", accountKey: "user_seedheavy01", windowKey: "plan_included", device: "seed-dev-heavy-mbp", fromTick: 0, unit: "percent", periodH: 720, limit: 2000 },
    { userId: USERS[0].id, provider: "cursor", accountKey: "user_seedheavy01", windowKey: "plan_auto", device: "seed-dev-heavy-mbp", fromTick: 0, unit: "percent", periodH: 720 },
    { userId: USERS[0].id, provider: "antigravity", accountKey: "heavy@seed.review.invalid", windowKey: "gemini-pro-5h", device: "seed-dev-heavy-mbp", fromTick: 0, unit: "percent", periodH: 5 },
    { userId: USERS[0].id, provider: "grok-build", accountKey: "xai-seed-heavy", windowKey: "credits_pool", device: "seed-dev-heavy-srv", fromTick: 0, unit: "percent", periodH: 720, limit: 50000 },
    { userId: USERS[1].id, provider: "codex-chatgpt", accountKey: "acct-seed-light1", windowKey: "rate_limit_primary", device: "seed-dev-light-1", fromTick: ticks - 30 * 96, unit: "percent", periodH: 5 },
    { userId: USERS[1].id, provider: "codex-chatgpt", accountKey: "acct-seed-light1", windowKey: "rate_limit_secondary", device: "seed-dev-light-1", fromTick: ticks - 30 * 96, unit: "percent", periodH: 168 }
  ];
  for (const s of streams) {
    let util = rand() * 0.3;
    const periodMs = s.periodH * HOUR;
    for (let t = Math.max(0, s.fromTick); t < ticks; t++) {
      // stale srv device stops reporting 9 days before anchor
      if (s.device === "seed-dev-heavy-srv" && t > ticks - 9 * 96) break;
      const capturedAt = new Date(start.getTime() + t * TICK + ri(0, 40) * 1000);
      const periodStart = Math.floor(capturedAt.getTime() / periodMs) * periodMs;
      const resetsAt = new Date(periodStart + periodMs);
      if (capturedAt.getTime() - periodStart < TICK) util = rand() * 0.05;
      util = Math.min(1, util + rand() * (s.periodH <= 5 ? 0.04 : 0.002));
      const utilization = util.toFixed(4);
      quotaRows.push({
        id: cuid(capturedAt),
        userId: s.userId,
        provider: s.provider,
        accountKey: s.accountKey,
        windowKey: s.windowKey,
        utilization,
        usedRaw: s.limit ? BigInt(Math.round(util * s.limit)) : null,
        limitRaw: s.limit ? BigInt(s.limit) : null,
        unit: s.unit,
        resetsAt,
        capturedAt,
        capturedBy: s.device,
        rawJson:
          s.provider === "codex-chatgpt"
            ? { used_percent: Math.round(util * 100), limit_window_seconds: s.periodH * 3600, reset_at: Math.floor(resetsAt.getTime() / 1000) }
            : s.provider === "antigravity"
              ? { group: "Gemini Pro", bucketId: s.windowKey, window: "5h", remaining_fraction: Number((1 - util).toFixed(6)), limit_window_seconds: 18000 }
              : { limit_window_seconds: s.periodH * 3600 }
      });
    }
  }
  // plan label rows: hourly (agent re-sends plan rows each tick, but label rows are tiny)
  for (let t = 0; t < ticks; t += 4) {
    const capturedAt = new Date(start.getTime() + t * TICK + 5000);
    quotaRows.push({ id: cuid(capturedAt), userId: USERS[0].id, provider: "codex-chatgpt", accountKey: "acct-seed-heavy-primary", windowKey: "plan", unit: "label", capturedAt, capturedBy: "seed-dev-heavy-mbp", rawJson: { label: "pro" } });
  }
  quotaRows.sort((a, b) => (a.capturedAt as Date).getTime() - (b.capturedAt as Date).getTime());
  await insertChunks("QuotaSnapshot", quotaRows, (c) => prisma.quotaSnapshot.createMany({ data: c }), 2000, 4);

  // ---- model prices (global overlay: unpriced models in various lifecycle states)
  const unpriced = [...unpricedSeen].map((m) => normalizeModelKey(m)!).filter((k, i, a) => a.indexOf(k) === i);
  const extraKeys = Array.from({ length: 30 }, (_, i) => `seed-legacy-model-${i}`);
  const statuses = ["detected", "pending_review", "auto_applied", "approved", "rejected", "failed", "ignored"];
  const mpRows: Prisma.ModelPriceCreateManyInput[] = [...unpriced, ...extraKeys].map((modelKey, i) => {
    // keep the seen-in-usage unpriced keys mostly non-billable so "unpriced" paths are exercised,
    // but price one of them (approved) so the overlay path is exercised too.
    const status = i < unpriced.length ? (i === 0 ? "approved" : i === 1 ? "auto_applied" : i % 2 === 0 ? "pending_review" : "detected") : statuses[i % statuses.length];
    const billable = status === "approved" || status === "auto_applied";
    const firstSeen = new Date(start.getTime() + ri(0, DAYS - 1) * DAY);
    return {
      id: `seed-mp-${i}`,
      modelKey,
      input: billable || status === "pending_review" ? "1.25" : null,
      cacheRead: billable ? "0.125" : null,
      cacheWrite: billable && i % 2 === 0 ? "1.5625" : null,
      output: billable || status === "pending_review" ? "10" : null,
      status,
      source: billable ? (status === "approved" ? "manual" : "litellm") : status === "pending_review" ? "llm-websearch" : null,
      sourceUrl: billable ? "https://example.invalid/pricing" : null,
      confidence: billable ? "high" : status === "pending_review" ? "low" : null,
      rawLookup: billable ? { input_cost_per_token: 1.25e-6, output_cost_per_token: 1e-5 } : Prisma.JsonNull,
      notes: status === "failed" ? "lookup timeout" : null,
      firstSeenAt: firstSeen,
      pricedAt: billable ? new Date(firstSeen.getTime() + HOUR) : null,
      verifiedAt: status === "approved" ? new Date(firstSeen.getTime() + DAY) : null,
      reviewedById: status === "approved" || status === "rejected" ? USERS[0].id : null,
      createdAt: firstSeen,
      updatedAt: new Date(firstSeen.getTime() + DAY)
    };
  });
  await prisma.modelPrice.createMany({ data: mpRows });
  bump("ModelPrice", mpRows.length);

  // ---- collector state
  const csRows: Prisma.CollectorStateCreateManyInput[] = [];
  for (const u of USERS) {
    for (const [source] of u.sources) {
      for (const dv of u.devices) {
        for (let k = 0; k < (source === "claude-code" || source === "codex" ? 6 : 2); k++) {
          csRows.push({
            id: `seed-cs-${csRows.length}`,
            userId: u.id,
            source,
            key: `${dv.id}:${dv.home}/.${source}/sessions/file-${k}.jsonl`,
            cursor: { offset: ri(0, 5_000_000), mtimeMs: anchor.getTime() - ri(0, 30) * DAY, inode: ri(1, 1e9) },
            createdAt: start,
            updatedAt: new Date(anchor.getTime() - ri(0, 3) * DAY)
          });
        }
      }
    }
  }
  await prisma.collectorState.createMany({ data: csRows });
  bump("CollectorState", csRows.length);

  // ---- harness console (heavy user, 12 projects)
  const heavy = USERS[0];
  const heavyRepoProjects = projectsByUser.get(heavy.id)!.filter((p) => p.repoKey);
  const hpRows: Prisma.HarnessProjectCreateManyInput[] = [];
  const trRows: Prisma.HarnessTransitionCreateManyInput[] = [];
  const arRows: Prisma.HarnessBatchArchiveCreateManyInput[] = [];
  const gateRows: Prisma.HarnessGateCreateManyInput[] = [];
  const runRows: Prisma.HarnessDispatchRunCreateManyInput[] = [];
  const intentRows: Prisma.HarnessModeIntentCreateManyInput[] = [];
  const dispatchUsage: Prisma.UsageEventCreateManyInput[] = [];
  const hpDefs = Array.from({ length: 12 }, (_, i) => ({
    project: heavyRepoProjects[i < 10 ? i : i - 10],
    device: i < 10 ? (i < 8 ? "seed-dev-heavy-mbp" : "seed-dev-heavy-srv") : "seed-dev-heavy-wsl"
  }));
  const features = (n: number, done: number, batch: string) =>
    Array.from({ length: n }, (_, k) => ({
      id: `F${String(k + 1).padStart(3, "0")}`,
      title: `${batch} feature ${k + 1}`,
      status: k < done ? "done" : k === done ? "in_progress" : "pending",
      executor: k === n - 1 ? "evaluator" : "generator"
    }));
  const modes = {
    framework: { version: "1.4.0", commit: hex(12), adopted: true, managedCount: 42, drift: { ok: 40, modified: 1, missing: 0, customized: 1 }, scanned: true },
    execution: "fast",
    autonomy: { enabled: false },
    dispatch: { enabled: true },
    gate: { mode: "signed" },
    machinery: { hooks: true }
  };
  hpDefs.forEach((def, hi) => {
    const hpId = `seed-hp-${String(hi).padStart(2, "0")}`;
    let t = start.getTime() + ri(0, 10) * DAY + ri(0, 23) * HOUR;
    let prevObserved: Date | null = null;
    let prevStatus: string | null = null;
    let prevBatch: string | null = null;
    let batchNo = 0;
    let last = { status: "planning", batch: "", fixRounds: 0, total: 5, completed: 0, headSha: hex(40) };
    const mtx = (toStatus: string, toBatch: string, fixRounds: number, at: number, headSha: string) => {
      const observedAt = new Date(at);
      trRows.push({
        id: cuid(observedAt),
        userId: heavy.id,
        harnessProjectId: hpId,
        fromStatus: prevStatus,
        toStatus,
        fromBatch: prevBatch,
        toBatch,
        batchBoundary: prevBatch !== null && prevBatch !== toBatch,
        fixRounds,
        headSha,
        observedAfter: prevObserved ? new Date(at - ri(20, 70) * 1000) : null,
        observedAt,
        createdAt: observedAt
      });
      prevStatus = toStatus;
      prevBatch = toBatch;
      prevObserved = observedAt;
    };
    while (t < anchor.getTime()) {
      batchNo++;
      const batch = `BL-SEED${hi}-${String(batchNo).padStart(3, "0")}`;
      const total = ri(3, 9);
      const fixRounds = weighted([[0, 55], [1, 25], [2, 12], [3, 6], [6, 2]] as const);
      const superseded = rand() < 0.05;
      const headSha = hex(40);
      const phases: Array<[string, number]> = [
        ["planning", ri(1, 18) * HOUR],
        ["building", ri(4, 40) * HOUR],
        ["verifying", ri(1, 8) * HOUR]
      ];
      for (let r = 1; r <= fixRounds; r++) phases.push(["fixing", ri(1, 10) * HOUR], ["reverifying", ri(1, 4) * HOUR]);
      phases.push(["done", 0]);
      let fr = 0;
      let reachedDone = false;
      let lastPhase = "planning";
      for (let pi = 0; pi < phases.length; pi++) {
        const [phase, dur] = phases[pi];
        if (t >= anchor.getTime()) break;
        if (superseded && pi === 2) break;
        if (phase === "fixing") fr++;
        // 3% of polls compress a phase (agent offline) -> non-adjacent edge
        if (!(phase !== "done" && pi > 0 && rand() < 0.03)) mtx(phase, batch, fr, t, headSha);
        lastPhase = phase;
        if (phase === "done") reachedDone = true;
        // gates at planning->building (spec_lock) and verifying->done (phase_advance)
        if (phase === "planning" || (phase === "verifying" && fixRounds === 0) || phase === "reverifying") {
          const raisedAt = new Date(t + dur - ri(5, 60) * MIN);
          const decided = raisedAt.getTime() + ri(2, 240) * MIN < anchor.getTime();
          const gid = `gate-${batch}-${pi}`;
          gateRows.push({
            id: cuid(raisedAt),
            userId: heavy.id,
            harnessProjectId: hpId,
            gateId: gid,
            kind: phase === "planning" ? "spec_lock" : "phase_advance",
            batch,
            fromStatus: phase,
            toStatus: phase === "planning" ? "building" : "done",
            detail: `Approve ${phase} -> ${phase === "planning" ? "building" : "done"} for ${batch}`,
            evidence: [`docs/specs/${batch}-spec.md`, `docs/test-reports/${batch}-verdict.json`],
            raisedAt,
            raisedBy: "orchestrator",
            decisionAction: decided ? (rand() < 0.93 ? "approve" : "reject") : null,
            decisionBy: decided ? heavy.email : null,
            decisionAt: decided ? new Date(raisedAt.getTime() + ri(2, 200) * MIN) : null,
            decisionNote: decided && rand() < 0.2 ? "lgtm" : null,
            decisionOnce: true,
            decisionSig: decided ? Buffer.from(hex(128), "hex").toString("base64") : null,
            relayedAt: decided ? new Date(raisedAt.getTime() + ri(201, 220) * MIN) : null,
            consumedAt: decided ? new Date(raisedAt.getTime() + ri(221, 239) * MIN) : null,
            notifiedAt: new Date(raisedAt.getTime() + ri(1, 3) * MIN),
            createdAt: raisedAt,
            updatedAt: raisedAt
          });
        }
        // dispatch runs during building / verifying / fixing / reverifying
        if (phase === "building" || phase === "verifying" || phase === "fixing" || phase === "reverifying") {
          const nRuns = phase === "building" ? ri(1, Math.min(total, 5)) : 1;
          for (let k = 0; k < nRuns; k++) {
            const startedAt = new Date(t + Math.floor(rand() * Math.max(dur - HOUR, MIN)));
            const durationMs = ri(60, 5400) * 1000;
            const finishedAt = new Date(startedAt.getTime() + durationMs);
            const role = phase === "building" || phase === "fixing" ? "generator" : "evaluator";
            const fam = role === "generator" ? weighted([["codex", 6], ["kimi", 2], ["claude", 2]] as const) : weighted([["claude", 6], ["codex", 3], ["kimi", 1]] as const);
            const outcome = weighted([["success", 88], ["failed", 6], ["timeout", 4], ["cancelled", 2]] as const);
            const taskId = `task-${hpId}-${batchNo}-${pi}-${k}`;
            const capture = fam === "codex" ? "materialize" : fam === "kimi" ? "attribution_only" : null;
            const usageIn = capture ? logn(400_000, 0.8, 1000, 20_000_000) : null;
            const usageCached = usageIn ? Math.round(usageIn * 0.85) : null;
            const usageOut = capture ? logn(15_000, 0.8, 10, 2_000_000) : null;
            runRows.push({
              id: cuid(startedAt),
              userId: heavy.id,
              harnessProjectId: hpId,
              runId: `run-${hpId}-${batchNo}-${pi}-${k}`,
              taskId,
              batch,
              feature: `F${String((k % total) + 1).padStart(3, "0")}`,
              role,
              agentId: `${fam}-cli`,
              modelFamily: fam,
              transport: fam === "claude" ? "subagent" : "local-cli",
              lockedSha: headSha,
              startedAt,
              finishedAt,
              durationMs,
              outcome,
              exitCode: outcome === "success" ? 0 : outcome === "timeout" ? 124 : 1,
              verdict: role === "evaluator" && outcome === "success" ? (pi === phases.length - 2 ? "PASS" : "FAIL") : null,
              artifactPath: outcome === "success" ? `docs/test-reports/${batch}-${role}-${k}.json` : null,
              artifactSha256: outcome === "success" ? hex(64) : null,
              errorSummary: outcome === "success" ? null : `${outcome}: exit`,
              usageModel: fam === "codex" ? "gpt-5.5" : fam === "kimi" ? "kimi-for-coding" : null,
              usageInputTokens: usageIn,
              usageCachedInputTokens: usageCached,
              usageCacheWriteTokens: capture ? 0 : null,
              usageOutputTokens: usageOut,
              usageReasoningTokens: usageOut ? Math.round(usageOut * 0.4) : null,
              usageTurns: capture ? ri(5, 120) : null,
              usageCapture: capture,
              createdAt: finishedAt,
              updatedAt: finishedAt
            });
            if (capture === "materialize" && usageIn && usageOut && finishedAt.getTime() < anchor.getTime()) {
              dispatchUsage.push({
                id: cuid(finishedAt),
                userId: heavy.id,
                deviceId: def.device,
                source: "codex",
                sourceEventId: `dispatch:${taskId}`,
                projectId: def.project.id,
                workspacePath: def.project.workspacePath ?? null,
                localWorkspacePath: def.project.workspacePath ?? null,
                repoKey: def.project.repoKey ?? null,
                model: "gpt-5.5",
                inputTokens: usageIn,
                cachedInputTokens: usageCached ?? 0,
                outputTokens: usageOut,
                reasoningOutputTokens: Math.round(usageOut * 0.4),
                totalTokens: usageIn + usageOut,
                occurredAt: finishedAt,
                createdAt: new Date(finishedAt.getTime() + 60_000),
                rawJson: { dispatch: { taskId, runId: `run-${hpId}-${batchNo}-${pi}-${k}`, batch, role } }
              });
            }
          }
        }
        last = { status: phase, batch, fixRounds: fr, total, completed: phase === "done" ? total : Math.min(total - 1, pi), headSha };
        t += dur;
      }
      // archive rows
      if (reachedDone || superseded || t < anchor.getTime()) {
        const doneAt = reachedDone ? new Date(t) : null;
        arRows.push({
          id: cuid(new Date(t)),
          userId: heavy.id,
          harnessProjectId: hpId,
          repoKey: def.project.repoKey!,
          batch,
          status: reachedDone ? "done" : lastPhase,
          fixRounds: fr,
          completedCount: reachedDone ? total : 0,
          totalCount: total,
          headSha,
          signoff: reachedDone ? `docs/test-reports/${batch}-signoff.md` : null,
          dashboardUrl: null,
          features: features(total, reachedDone ? total : 1, batch),
          firstPass: reachedDone && fr === 0,
          archivedReason: reachedDone ? "done" : "superseded",
          doneAt,
          reportedAt: new Date(t + ri(1, 60) * 1000),
          createdAt: new Date(t),
          updatedAt: new Date(t + ri(1, 600) * 1000)
        });
      }
      t += ri(1, 48) * HOUR; // idle gap before next batch
    }
    // mode intents: ~8 per project with assorted lifecycle states
    for (let k = 0; k < 8; k++) {
      const issuedAt = new Date(start.getTime() + ri(0, DAYS - 1) * DAY + ri(0, 23) * HOUR);
      const status = weighted([["applied", 5], ["superseded", 2], ["expired", 1], ["failed", 1], ["issued", 0.5], ["relayed", 0.3], ["staged", 0.3]] as const);
      const intentId = uuid();
      intentRows.push({
        id: cuid(issuedAt),
        userId: heavy.id,
        harnessProjectId: hpId,
        intentId,
        payload: { v: 1, intent_id: intentId, repo_key: def.project.repoKey, issued_at: issuedAt.toISOString(), changes: { execution: "fast", autonomy: { enabled: false } } },
        signature: Buffer.from(hex(128), "hex").toString("base64"),
        status,
        issuedBy: heavy.email,
        issuedAt,
        intentExpiresAt: new Date(issuedAt.getTime() + DAY),
        relayedAt: status === "issued" ? null : new Date(issuedAt.getTime() + 2 * MIN),
        stagedAt: ["staged", "applied"].includes(status) ? new Date(issuedAt.getTime() + 5 * MIN) : null,
        appliedAt: status === "applied" ? new Date(issuedAt.getTime() + 6 * HOUR) : null,
        failedAt: status === "failed" ? new Date(issuedAt.getTime() + 10 * MIN) : null,
        appliedBatch: status === "applied" ? `BL-SEED${hi}-001` : null,
        stagedCommitSha: ["staged", "applied"].includes(status) ? hex(40) : null,
        failureCode: status === "failed" ? "head_mismatch" : null,
        failureDetail: status === "failed" ? "HEAD moved since intent was issued" : null,
        createdAt: issuedAt,
        updatedAt: issuedAt
      });
    }
    const reportedAt = def.device === "seed-dev-heavy-srv" ? new Date(anchor.getTime() - 9 * DAY) : new Date(anchor.getTime() - ri(10, 120) * 1000);
    hpRows.push({
      id: hpId,
      userId: heavy.id,
      deviceId: def.device,
      repoKey: def.project.repoKey!,
      name: def.project.name,
      projectId: def.project.id,
      status: last.status,
      batch: last.batch,
      fixRounds: last.fixRounds,
      completedCount: last.completed,
      totalCount: last.total,
      headSha: last.headSha,
      signoff: last.status === "done" ? `docs/test-reports/${last.batch}-signoff.md` : null,
      dashboardUrl: hi % 3 === 0 ? `https://example.invalid/dash/${hpId}` : null,
      autonomyStatus: hi % 4 === 0 ? "running" : null,
      lastHaltCondition: hi === 5 ? "budget" : null,
      lastHaltDetail: hi === 5 ? "token budget exhausted" : null,
      features: features(last.total, last.completed, last.batch),
      modes,
      reportedAt,
      createdAt: start,
      updatedAt: reportedAt
    });
  });
  await prisma.harnessProject.createMany({ data: hpRows });
  bump("HarnessProject", hpRows.length);
  trRows.sort((a, b) => (a.observedAt as Date).getTime() - (b.observedAt as Date).getTime());
  await insertChunks("HarnessTransition", trRows, (c) => prisma.harnessTransition.createMany({ data: c }));
  await insertChunks("HarnessBatchArchive", arRows, (c) => prisma.harnessBatchArchive.createMany({ data: c }));
  await insertChunks("HarnessGate", gateRows, (c) => prisma.harnessGate.createMany({ data: c }));
  await insertChunks("HarnessDispatchRun", runRows, (c) => prisma.harnessDispatchRun.createMany({ data: c }));
  await insertChunks("HarnessModeIntent", intentRows, (c) => prisma.harnessModeIntent.createMany({ data: c }));
  await insertChunks("UsageEvent", dispatchUsage, (c) => prisma.usageEvent.createMany({ data: c }));

  console.log(`[seed] inserted in ${((Date.now() - t0) / 1000).toFixed(1)}s; running VACUUM ANALYZE`);
  await prisma.$executeRawUnsafe("VACUUM ANALYZE");

  // ---- verify counts from the DB (source of truth for the manifest)
  const dbCounts: Record<string, number> = {};
  for (const tname of [...TABLES].reverse()) {
    const r = await prisma.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*)::bigint AS n FROM "${tname}"`);
    dbCounts[tname] = Number(r[0].n);
  }
  const perUser = await prisma.$queryRawUnsafe<Array<{ userId: string; n: bigint; min: Date; max: Date }>>(
    `SELECT "userId", count(*)::bigint AS n, min("occurredAt") AS min, max("occurredAt") AS max FROM "UsageEvent" GROUP BY 1 ORDER BY 1`
  );
  const manifest = {
    generatedAt: new Date().toISOString(),
    anchor: anchor.toISOString(),
    windowStart: start.toISOString(),
    seconds: Math.round((Date.now() - t0) / 1000),
    counts: dbCounts,
    usageByUser: perUser.map((r) => ({ userId: r.userId, rows: Number(r.n), min: r.min.toISOString(), max: r.max.toISOString() })),
    unpricedModelsInUsage: [...unpricedSeen].sort(),
    users: USERS.map((u) => ({ id: u.id, email: u.email, role: u.role, timezone: u.timezone, devices: u.devices.map((d) => d.id) })),
    harnessProjects: hpRows.map((h) => ({ id: h.id, deviceId: h.deviceId, repoKey: h.repoKey, projectId: h.projectId, status: h.status, batch: h.batch }))
  };
  const here = dirname(fileURLToPath(import.meta.url));
  writeFileSync(join(here, "seed-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(JSON.stringify({ anchor: manifest.anchor, seconds: manifest.seconds, counts: dbCounts, usageByUser: manifest.usageByUser }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
