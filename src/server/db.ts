import { PrismaClient } from "@prisma/client";

const PRISMA_SYMBOL = Symbol.for("@tokenizer/prisma");

const globalForPrisma = globalThis as Record<symbol, PrismaClient | undefined>;

export const prisma =
  globalForPrisma[PRISMA_SYMBOL] ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"]
  });

globalForPrisma[PRISMA_SYMBOL] = prisma;
