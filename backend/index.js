import express from "express";
import { Pool } from "pg";
import * as jose from "jose";

const app = express();
app.use(express.json({ limit: "2mb" }));

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

const AUD = process.env.POWERSYNC_AUD ?? "powersync-dev";
const KID = "powersync-dev";
const SECRET = process.env.POWERSYNC_HS256_SECRET ?? "super-secret-change-me";

function base64url(input) {
  return Buffer.from(input).toString("base64url");
}

/**
 * Add new tables here.
 * For new columns, just add them to columns[].
 *
 * type (key) must match what Android sends in payload.type
 * table/columns must match real Postgres schema
 */
const TABLE_SPECS = {
  customers: {
    table: "customers",
    idColumn: "id",
    columns: ["customername", "description", "customercode"],
  },
  products: {
    table: "products",
    idColumn: "id",
    columns: ["productname", "productcode"],
  },
};

function pickAllowedColumns(spec, data) {
  if (!data || typeof data !== "object") return [];
  const allowed = new Set(spec.columns);
  return Object.keys(data).filter((k) => allowed.has(k));
}

function buildUpsertForProvidedColumns(spec, providedCols) {
  const insertCols = [spec.idColumn, ...providedCols];
  const colList = insertCols.map((c) => `"${c}"`).join(", ");
  const placeholders = insertCols.map((_, i) => `$${i + 1}`).join(", ");

  const updates =
    providedCols.length === 0
      ? ""
      : providedCols.map((c) => `"${c}" = EXCLUDED."${c}"`).join(", ");

  const sql =
    providedCols.length === 0
      ? `
        INSERT INTO "${spec.table}" ("${spec.idColumn}")
        VALUES ($1)
        ON CONFLICT ("${spec.idColumn}") DO NOTHING
      `
      : `
        INSERT INTO "${spec.table}" (${colList})
        VALUES (${placeholders})
        ON CONFLICT ("${spec.idColumn}") DO UPDATE SET
          ${updates}
      `;

  return sql.trim();
}

function buildDeleteSql(spec) {
  return `DELETE FROM "${spec.table}" WHERE "${spec.idColumn}" = $1`;
}

function groupOpsByType(ops) {
  const groups = new Map();
  for (const e of ops) {
    const type = e?.type ?? "";
    if (!groups.has(type)) groups.set(type, []);
    groups.get(type).push(e);
  }
  return groups;
}

app.get("/health", (_, res) => res.json({ ok: true }));

app.get("/api/auth/token", async (req, res) => {
  const sub = req.query.sub?.toString() ?? "test-user";

  const jwk = { kty: "oct", alg: "HS256", kid: KID, k: base64url(SECRET) };
  const key = await jose.importJWK(jwk);

  const token = await new jose.SignJWT({})
    .setProtectedHeader({ alg: "HS256", kid: KID })
    .setSubject(sub)
    .setAudience(AUD)
    .setIssuedAt()
    .setExpirationTime("12h")
    .sign(key);

  res.json({ token });
});

/**
 * Upload endpoint:
 * - receives batch { crud: [...] }
 * - processes each type in its own DB transaction
 * - ensures entity isolation: failure in one type does NOT rollback others
 * - returns per-type status so client can decide to complete tx or retry
 */
app.post("/api/upload", async (req, res) => {
  const body = req.body;

  console.log("UPLOAD BODY keys:", Object.keys(body ?? {}));
  console.log(
    "UPLOAD CRUD sample:",
    JSON.stringify(body?.crud?.[0] ?? null, null, 2)
  );

  const ops = body?.crud;
  if (!Array.isArray(ops)) {
    return res.status(400).json({ error: "Expected body.crud as array" });
  }

  const groups = groupOpsByType(ops);

  const result = {
    ok: true,
    summary: {
      totalOps: ops.length,
      types: {},
    },
  };

  const client = await pool.connect();
  try {
    for (const [type, typeOps] of groups.entries()) {
      const spec = TABLE_SPECS[type];

      if (!spec) {
        console.log("SKIP unknown type:", type);
        result.summary.types[type] = {
          status: "skipped",
          skipped: typeOps.length,
          reason: "unknown type",
        };
        continue;
      }

      let applied = 0;
      let skipped = 0;

      try {
        await client.query("BEGIN");

        for (const e of typeOps) {
          const op = (e?.op ?? "").toUpperCase(); // PUT | PATCH | DELETE
          const id = e?.id ?? e?.data?.[spec.idColumn];
          const data = e?.data ?? null;

          if (!id) {
            skipped++;
            continue;
          }

          if (op === "DELETE") {
            await client.query(buildDeleteSql(spec), [id]);
            applied++;
            continue;
          }

          if (op === "PUT" || op === "PATCH") {
            const providedCols = pickAllowedColumns(spec, data);

            const sql = buildUpsertForProvidedColumns(spec, providedCols);
            const values = [id, ...providedCols.map((c) => data?.[c])];

            await client.query(sql, values);
            applied++;
            continue;
          }

          console.log("SKIP unknown op:", op, "entry:", JSON.stringify(e).slice(0, 800));
          skipped++;
        }

        await client.query("COMMIT");

        result.summary.types[type] = {
          status: "committed",
          applied,
          skipped,
        };
      } catch (errType) {
        await client.query("ROLLBACK");

        console.error(`TYPE FAILED type=${type}:`, errType?.message ?? errType);

        result.ok = false; // partial failure
        result.summary.types[type] = {
          status: "rolled_back",
          applied,
          skipped,
          error: errType?.message ?? "Unknown error",
        };

        // Continue with next type (entity isolation)
        continue;
      }
    }

    // We return 200 even for partial failures.
    // Client should inspect per-type statuses and decide whether to complete tx.
    res.status(200).json(result);
  } catch (err) {
    console.error("UPLOAD ERROR (system):", err);
    res.status(500).json({ error: err?.message ?? "Unknown error" });
  } finally {
    client.release();
  }
});

app.listen(6060, "0.0.0.0", () => console.log("Backend listening on :6060"));
