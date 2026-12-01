// Comandos de base de datos sin escribir la contraseña en la terminal.
// Lee SUPABASE_DB_URL de .env.local (ver .env.local.example).
//   npm run db:push    → aplica las migraciones pendientes de supabase/migrations
//   npm run db:status  → lista qué migraciones están aplicadas en la base
//   npm run db:baseline → marca la migración inicial como aplicada, sin
//                         correrla (una sola vez, en bases que ya tenían
//                         el esquema de supabase/schema.sql)
import { spawnSync } from "node:child_process";

const BASELINE = "20261201000000";

const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error("Falta SUPABASE_DB_URL en .env.local (ver .env.local.example).");
  process.exit(1);
}

const run = (args) =>
  spawnSync("npx", ["supabase", ...args, "--db-url", `"${url}"`], {
    stdio: "inherit",
    shell: true,
  }).status ?? 1;

const commands = {
  push: () => run(["db", "push"]),
  status: () => run(["migration", "list"]),
  baseline: () => run(["migration", "repair", "--status", "applied", BASELINE]),
};

const cmd = commands[process.argv[2]];
if (!cmd) {
  console.error(`Uso: node scripts/db.mjs ${Object.keys(commands).join("|")}`);
  process.exit(1);
}
process.exit(cmd());
