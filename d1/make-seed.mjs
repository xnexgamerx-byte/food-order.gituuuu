// Generates d1/seed.sql from the ORIGINAL artifacts/api-server/src/seed.ts (so the data stays identical),
// by running that file against a stub "db" that records INSERTs as SQL instead of talking to Postgres.
//
//   node d1/make-seed.mjs
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(dir, "..", "artifacts", "api-server", "src", "seed.ts"), "utf8");

const stub = `
const __sql: string[] = [];
const __counters: Record<string, number> = {};
const __snake = (s: string) => s.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
const __lit = (v: unknown) =>
  v === null || v === undefined ? "NULL"
  : typeof v === "boolean" ? (v ? "1" : "0")
  : typeof v === "number" ? String(v)
  : "'" + String(v).replace(/'/g, "''") + "'";
const categoriesTable = { __t: "categories" };
const restaurantsTable = { __t: "restaurants" };
const menuItemsTable = { __t: "menu_items" };
const db = {
  delete: async (_t: unknown) => undefined,
  insert: (t: { __t: string }) => ({
    values: (rows: any) => {
      const list = (Array.isArray(rows) ? rows : [rows]).map((r: any) => ({
        id: (__counters[t.__t] = (__counters[t.__t] ?? 0) + 1),
        ...r,
      }));
      for (const r of list) {
        const cols = Object.keys(r).map(__snake);
        __sql.push(\`INSERT INTO \${t.__t} (\${cols.join(", ")}) VALUES (\${Object.values(r).map(__lit).join(", ")});\`);
      }
      return { returning: async () => list };
    },
  }),
};
`;

let body = src
  .replace(/import[\s\S]*?from\s+["']@workspace\/db["'];?/g, "")
  .replace(/process\.exit\(0\);?/g, "return;");
// drop the trailing "seed().catch(...)" runner
body = body.replace(/\nseed\(\)\.catch[\s\S]*$/, "\n");

const tmp = join(dir, ".tmp-seed.ts");
writeFileSync(tmp, stub + body + "\nexport default async function run() { await seed(); return __sql; }\n");
try {
  const mod = await import(pathToFileURL(tmp).href);
  const origLog = console.log;
  console.log = () => {};
  const sql = await mod.default();
  console.log = origLog;
  writeFileSync(join(dir, "seed.sql"), sql.join("\n") + "\n");
  console.log(`Wrote d1/seed.sql (${sql.length} statements)`);
} finally {
  unlinkSync(tmp);
}
