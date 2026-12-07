import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS_DIR = join(process.cwd(), "prisma", "migrations");

function stripLineComments(sql: string): string {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .trim();
}

function splitStatements(sql: string): string[] {
  return stripLineComments(sql)
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
}

describe("20261207100* CONCURRENTLY index governance migrations", () => {
  it("enforces single-statement CONCURRENTLY DDL and create-before-drop ordering", () => {
    const dirs = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.startsWith("20261207100"))
      .sort();

    expect(dirs.length).toBe(17);

    const createDirs: string[] = [];
    const dropDirs: string[] = [];

    for (const dir of dirs) {
      const sql = readFileSync(join(MIGRATIONS_DIR, dir, "migration.sql"), "utf8");
      const statements = splitStatements(sql);
      const upper = statements.join("\n").toUpperCase();

      if (/\b(CREATE|DROP)\s+(UNIQUE\s+)?INDEX\b/.test(upper)) {
        // Prisma runs multi-statement migration files in a transaction block,
        // which PostgreSQL rejects for CONCURRENTLY index DDL.
        expect(statements, `${dir} must contain strictly 1 SQL statement`).toHaveLength(1);
        expect(upper, `${dir} must use CONCURRENTLY`).toMatch(/\bCONCURRENTLY\b/);
        if (/\bCREATE\s+(UNIQUE\s+)?INDEX\b/.test(upper)) createDirs.push(dir);
        if (/\bDROP\s+INDEX\b/.test(upper)) dropDirs.push(dir);
      } else {
        expect(upper).toContain("CREATE STATISTICS");
        expect(upper).toContain("LOCK_TIMEOUT");
      }
    }

    expect(createDirs.length).toBe(7);
    expect(dropDirs.length).toBe(9);
    const maxCreate = createDirs[createDirs.length - 1];
    const minDrop = dropDirs[0];
    expect(maxCreate < minDrop).toBe(true);
  });
});
