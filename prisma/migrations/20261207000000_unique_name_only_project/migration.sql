-- Deduplicate any existing name-only Project rows (workspacePath IS NULL AND repoKey IS NULL)
-- sharing (userId, name) before adding the partial unique index. Repoint dependent FKs
-- (UsageEvent.projectId, HarnessProject.projectId) to the earliest row so ON DELETE SET NULL
-- never drops links.
WITH canonical AS (
  SELECT DISTINCT ON ("userId", "name")
    "userId",
    "name",
    "id" AS keep_id
  FROM "Project"
  WHERE "workspacePath" IS NULL AND "repoKey" IS NULL
  ORDER BY "userId", "name", "createdAt" ASC, "id" ASC
),
dups AS (
  SELECT p."id", c.keep_id
  FROM "Project" p
  JOIN canonical c
    ON c."userId" = p."userId"
   AND c."name" = p."name"
  WHERE p."workspacePath" IS NULL
    AND p."repoKey" IS NULL
    AND p."id" <> c.keep_id
)
UPDATE "UsageEvent" ue
SET "projectId" = d.keep_id
FROM dups d
WHERE ue."projectId" = d."id";

WITH canonical AS (
  SELECT DISTINCT ON ("userId", "name")
    "userId",
    "name",
    "id" AS keep_id
  FROM "Project"
  WHERE "workspacePath" IS NULL AND "repoKey" IS NULL
  ORDER BY "userId", "name", "createdAt" ASC, "id" ASC
),
dups AS (
  SELECT p."id", c.keep_id
  FROM "Project" p
  JOIN canonical c
    ON c."userId" = p."userId"
   AND c."name" = p."name"
  WHERE p."workspacePath" IS NULL
    AND p."repoKey" IS NULL
    AND p."id" <> c.keep_id
)
UPDATE "HarnessProject" hp
SET "projectId" = d.keep_id
FROM dups d
WHERE hp."projectId" = d."id";

WITH canonical AS (
  SELECT DISTINCT ON ("userId", "name")
    "userId",
    "name",
    "id" AS keep_id
  FROM "Project"
  WHERE "workspacePath" IS NULL AND "repoKey" IS NULL
  ORDER BY "userId", "name", "createdAt" ASC, "id" ASC
),
dups AS (
  SELECT p."id"
  FROM "Project" p
  JOIN canonical c
    ON c."userId" = p."userId"
   AND c."name" = p."name"
  WHERE p."workspacePath" IS NULL
    AND p."repoKey" IS NULL
    AND p."id" <> c.keep_id
)
DELETE FROM "Project" p
USING dups d
WHERE p."id" = d."id";

CREATE UNIQUE INDEX "Project_userId_name_nameonly_key"
  ON "Project" ("userId", "name")
  WHERE "workspacePath" IS NULL AND "repoKey" IS NULL;
