// Rewrites stored progress (domain / task ids) after a cert's content restructure.
//
//   pnpm exec tsx scripts/migrate-content-ids.ts <certId> [<certId> ...] [--apply] [--remote]
//
// Reads content/_staging/<certId>.idmap.json for each cert. Without --apply it is a dry run that only
// reports what would change. It targets the local PGlite database unless --remote is passed, in which
// case it uses DATABASE_URL_UNPOOLED / NETLIFY_DATABASE_URL_UNPOOLED / DATABASE_URL / NETLIFY_DATABASE_URL.
// Safe to re-run: a second --apply changes nothing. Logic and tests: src/lib/id-migration.ts.
import "./env";
import fs from "node:fs";
import path from "node:path";
import { migrationDatabaseUrl } from "../src/lib/env";
import { migrateContentIds, parseIdMap, parseMigrationArgs, type MigrationReport } from "../src/lib/id-migration";
import type { Cert } from "../src/lib/content-types";

const CONTENT = path.join(process.cwd(), "content");

/** New domain names, from the staged cert if present, else certs.json. */
function newDomains(certId: string): Cert["domains"] {
  const staged = path.join(CONTENT, "_staging", `${certId}.cert.json`);
  try {
    if (fs.existsSync(staged)) return (JSON.parse(fs.readFileSync(staged, "utf8")) as Cert).domains ?? [];
    const certs = JSON.parse(fs.readFileSync(path.join(CONTENT, "certs.json"), "utf8")) as Cert[];
    return certs.find((c) => c.id === certId)?.domains ?? [];
  } catch {
    return [];
  }
}

/** questionId → { domainId, taskStatementId } from the content now on disk (the restructured bank). */
function currentQuestions(certId: string): Map<string, { domainId: string; taskStatementId: string }> {
  const out = new Map<string, { domainId: string; taskStatementId: string }>();
  const domainIds = new Set(newDomains(certId).map((d) => d.id));
  const dir = path.join(CONTENT, "questions", certId);
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    const m = /^([a-z0-9-]+)(\.part-\d+)?\.json$/.exec(name);
    if (!m || !domainIds.has(m[1])) continue;
    const data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { questions?: { id?: string; taskStatementId?: string }[] };
    for (const q of data.questions ?? []) {
      if (q?.id && q.taskStatementId && !out.has(q.id)) out.set(q.id, { domainId: m[1], taskStatementId: q.taskStatementId });
    }
  }
  return out;
}

function print(r: MigrationReport) {
  console.log(`\n== ${r.certId} (${r.dryRun ? "dry run, nothing written" : "applied"})`);
  for (const [table, n] of Object.entries(r.updated)) console.log(`  ${table.padEnd(18)} ${n} row${n === 1 ? "" : "s"}`);
  console.log(`  retired refs kept: questions ${r.retiredRefs.questions}, lessons ${r.retiredRefs.lessons}, flashcards ${r.retiredRefs.flashcards}`);
  for (const w of r.warnings) console.log(`  warning: ${w}`);
}

async function main() {
  const args = parseMigrationArgs(process.argv.slice(2));
  const maps = args.certIds.map((certId) => {
    const file = path.join(CONTENT, "_staging", `${certId}.idmap.json`);
    if (!fs.existsSync(file)) throw new Error(`Missing ${path.relative(process.cwd(), file)}`);
    return { certId, map: parseIdMap(JSON.parse(fs.readFileSync(file, "utf8"))) };
  });

  const target = migrationDatabaseUrl();
  if (target && !args.remote) {
    throw new Error(`${target.source} is set. This script only touches the local PGlite database unless you pass --remote.`);
  }

  let db: Parameters<typeof migrateContentIds>[0];
  let close: () => Promise<void>;
  if (args.remote) {
    if (!target) throw new Error("--remote given but no DATABASE_URL / NETLIFY_DATABASE_URL is set.");
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    const { drizzle } = await import("drizzle-orm/neon-serverless");
    const { default: ws } = await import("ws");
    const { configureNeon } = await import("../src/lib/neon-config");
    configureNeon(neonConfig, ws);
    const pool = new Pool({ connectionString: target.url });
    db = drizzle({ client: pool }) as unknown as typeof db;
    close = () => pool.end();
    console.log(`Database: ${target.source} (host ${new URL(target.url).host})`);
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const dir = process.env.PGLITE_DIR ?? path.join(process.env.DATA_DIR ?? path.join(process.cwd(), "data"), "pglite");
    if (!fs.existsSync(dir)) throw new Error(`No local database at ${dir}. Nothing to migrate.`);
    const client = new PGlite(dir);
    db = drizzle({ client }) as unknown as typeof db;
    close = () => client.close();
    console.log(`Database: local PGlite at ${dir}`);
  }

  try {
    for (const { certId, map } of maps) {
      print(await migrateContentIds(db, certId, map, { dryRun: !args.apply, domains: newDomains(certId), currentQuestions: currentQuestions(certId) }));
    }
    if (!args.apply) console.log("\nDry run only. Re-run with --apply to write these changes.");
  } finally {
    await close();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
