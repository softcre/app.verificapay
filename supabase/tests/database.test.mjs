// Tests de la base de datos: permisos por rol (RLS), límites del plan y RPCs.
// Todo corre dentro de UNA transacción que se deshace al final: no deja datos.
// Las migraciones de supabase/migrations que la base todavía no tiene se
// aplican dentro de esa transacción, así que sirven para probar una migración
// antes de hacer `npm run db:push`.
//
// Uso:  npm run test:db   (lee SUPABASE_DB_URL de .env.local)
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";

const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);

const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error("Falta SUPABASE_DB_URL en .env.local (ver .env.local.example).");
  process.exit(1);
}

const c = new pg.Client({ connectionString: url });
const q = (sql, params) => c.query(sql, params).then((r) => r.rows);

/** Usuarios (auth.users.id) y datos de prueba, por nombre. */
const users = {};
const orgs = {};
const wallets = {};
const payments = {};
let plan;

/** Ejecuta SQL como un usuario logueado. Devuelve filas o lanza el error de Postgres. */
async function as(user, sql, params) {
  await q("savepoint s");
  await q("select set_config('request.jwt.claims', $1, true)", [
    JSON.stringify({ sub: users[user], role: "authenticated" }),
  ]);
  await q("set local role authenticated");
  try {
    const rows = await q(sql, params);
    await q("reset role");
    // Sin esto, el SQL que sigue "como postgres" tendría auth.uid() de este
    // usuario y los triggers lo tratarían como una llamada de la API.
    await q("select set_config('request.jwt.claims', '', true)");
    await q("release savepoint s");
    return rows;
  } catch (e) {
    await q("rollback to savepoint s");
    await q("reset role");
    throw e;
  }
}

/** Ejecuta SQL sin sesión (anon key). Nunca deja cambios. */
async function asAnon(sql) {
  await q("savepoint s");
  await q("select set_config('request.jwt.claims', '', true)");
  await q("set local role anon");
  try {
    return await q(sql);
  } finally {
    await q("rollback to savepoint s");
    await q("reset role");
  }
}

const fails = (p, re) => assert.rejects(p, re);

/** anon no ve filas: o RLS las filtra o ni siquiera tiene permiso sobre la tabla. */
async function anonSeesNothing(table) {
  try {
    assert.equal((await asAnon(`select * from public.${table}`)).length, 0, table);
  } catch (e) {
    if (e instanceof assert.AssertionError) throw e;
    assert.match(e.message, /permission denied/);
  }
}

async function createUser(name, org, role, extra = {}) {
  const [u] = await q(
    `insert into auth.users (id, email, instance_id, aud, role)
     values (gen_random_uuid(), $1, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')
     returning id`,
    [`test-${name}-${Date.now()}@verificapay.test`]
  );
  users[name] = u.id;
  if (org) {
    await q(
      `insert into public.profiles (id, organization_id, full_name, role, status)
       values ($1, $2, $3, $4, $5)`,
      [u.id, orgs[org], `TEST ${name}`, role, extra.status ?? "active"]
    );
  }
}

async function createPayment(name, org, wallet, amount, status = "approved") {
  const [p] = await q(
    `insert into public.payments
       (organization_id, wallet_id, provider, provider_payment_id, amount, status,
        payer_name, provider_created_at, provider_updated_at)
     values ($1, $2, 'mercado_pago', $3, $4, $5, 'TEST pagador', now(), now())
     returning id`,
    [orgs[org], wallets[wallet], `test-${name}-${Date.now()}`, amount, status]
  );
  payments[name] = p.id;
}

async function applyPendingMigrations() {
  const applied = new Set(
    (await q("select version from supabase_migrations.schema_migrations")).map((r) => r.version)
  );
  const pending = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql") && !applied.has(f.split("_")[0]))
    .sort();
  for (const file of pending) {
    console.log(`# aplicando migración pendiente (se deshace al final): ${file}`);
    await q(readFileSync(new URL(file, MIGRATIONS_DIR), "utf8"));
  }
}

before(async () => {
  await c.connect();
  await q("begin");
  await applyPendingMigrations();

  // Plan chico para probar límites: 1 cajero, 1 billetera, solo Mercado Pago.
  [plan] = await q(
    `insert into public.plans (name, max_employees, max_wallets, allowed_providers, sort_order)
     values ($1, 1, 1, array['mercado_pago'], 999) returning id`,
    [`TEST plan ${Date.now()}`]
  );

  // Como postgres (sin auth.uid()) se puede elegir el plan.
  for (const name of ["plataforma", "a", "b"]) {
    const [o] = await q(
      "insert into public.organizations (name, plan_id) values ($1, $2) returning id",
      [`TEST comercio ${name}`, plan.id]
    );
    orgs[name] = o.id;
  }

  await createUser("superadmin", "plataforma", "superadmin");
  await createUser("ownerA", "a", "owner");
  await createUser("cajeroA", "a", "employee");
  await createUser("ownerB", "b", "owner");
  await createUser("cajeroB", "b", "employee");
  await createUser("nuevo", null); // usuario recién registrado, sin perfil
  await createUser("cajeroExtra", null); // para probar el límite de cajeros

  for (const name of ["a", "b"]) {
    const [w] = await q(
      `insert into public.wallets (organization_id, provider, alias, collector_id)
       values ($1, 'mercado_pago', $2, $3) returning id`,
      [orgs[name], `TEST billetera ${name}`, `test-collector-${name}-${Date.now()}`]
    );
    wallets[name] = w.id;
    await q(
      "insert into public.wallet_credentials (wallet_id, access_token) values ($1, 'TEST-token')",
      [w.id]
    );
  }

  await createPayment("a1", "a", "a", 1000);
  await createPayment("a2", "a", "a", 500, "pending");
  await createPayment("b1", "b", "b", 7000);

  await q(
    `insert into public.integration_events (organization_id, wallet_id, source, message)
     values ($1, $2, 'sync', 'TEST fallo')`,
    [orgs.a, wallets.a]
  );
});

after(async () => {
  await q("rollback");
  await c.end();
});

describe("anónimo (anon key)", () => {
  for (const table of [
    "organizations",
    "profiles",
    "wallets",
    "wallet_credentials",
    "payments",
    "integration_events",
  ]) {
    it(`no ve ${table}`, () => anonSeesNothing(table));
  }

  it("no puede leer los planes", async () => {
    await anonSeesNothing("plans");
  });
});

describe("pagos", () => {
  it("owner y cajero ven solo los pagos de su comercio", async () => {
    for (const user of ["ownerA", "cajeroA"]) {
      const rows = await as(user, "select id from payments where provider_payment_id like 'test-%'");
      assert.deepEqual(
        rows.map((r) => r.id).sort(),
        [payments.a1, payments.a2].sort(),
        user
      );
    }
  });

  it("el superadmin no ve ningún pago", async () => {
    assert.equal((await as("superadmin", "select id from payments")).length, 0);
  });

  it("payment_stats: el owner ve lo suyo, el superadmin ve 0", async () => {
    const [own] = await as("ownerA", "select * from payment_stats($1)", [orgs.a]);
    assert.deepEqual(
      [own.payments, own.approved, own.approved_amount].map(Number),
      [2, 1, 1000]
    );

    const [other] = await as("ownerA", "select * from payment_stats($1)", [orgs.b]);
    assert.equal(Number(other.payments), 0, "no ve stats de otro comercio");

    for (const org of [null, orgs.a, orgs.b]) {
      const [s] = await as("superadmin", "select * from payment_stats($1)", [org]);
      assert.deepEqual([s.payments, s.approved_amount].map(Number), [0, 0]);
    }
  });

  it("nadie escribe pagos por la API (solo el server con service_role)", async () => {
    await fails(
      as(
        "ownerA",
        `insert into payments (organization_id, wallet_id, provider, provider_payment_id, amount, status, provider_created_at, provider_updated_at)
         values ($1, $2, 'mercado_pago', 'test-fake', 1, 'approved', now(), now())`,
        [orgs.a, wallets.a]
      ),
      /row-level security/
    );
    assert.equal(
      (await as("ownerA", "update payments set amount = 1 where id = $1 returning id", [payments.a1])).length,
      0
    );
    assert.equal(
      (await as("ownerA", "delete from payments where id = $1 returning id", [payments.a1])).length,
      0
    );
  });
});

describe("billeteras y credenciales", () => {
  it("nadie lee wallet_credentials por la API", async () => {
    for (const user of ["ownerA", "cajeroA", "superadmin"]) {
      await fails(as(user, "select * from wallet_credentials"), /permission denied/);
    }
  });

  it("cada comercio ve sus billeteras; el superadmin ve todas", async () => {
    const own = await as("cajeroA", "select id from wallets where alias like 'TEST%'");
    assert.deepEqual(own.map((r) => r.id), [wallets.a]);
    const all = await as("superadmin", "select id from wallets where alias like 'TEST%'");
    assert.deepEqual(all.map((r) => r.id).sort(), [wallets.a, wallets.b].sort());
  });

  it("el cajero no administra billeteras", async () => {
    // Se sube el límite del plan para que lo que frene el alta sea RLS y no
    // el trigger de límites (que corre antes).
    await q("savepoint limite");
    try {
      await q("update plans set max_wallets = null where id = $1", [plan.id]);
      await fails(
        as("cajeroA", "insert into wallets (organization_id, provider, alias) values ($1, 'mercado_pago', 'x')", [orgs.a]),
        /row-level security/
      );
    } finally {
      await q("rollback to savepoint limite");
    }
    assert.equal(
      (await as("cajeroA", "update wallets set alias = 'x' where id = $1 returning id", [wallets.a])).length,
      0
    );
  });

  it("el owner no toca billeteras de otro comercio", async () => {
    assert.equal(
      (await as("ownerA", "update wallets set alias = 'x' where id = $1 returning id", [wallets.b])).length,
      0
    );
    assert.equal(
      (await as("ownerA", "delete from wallets where id = $1 returning id", [wallets.b])).length,
      0
    );
  });

  it("límites del plan: proveedor no permitido y cantidad máxima", async () => {
    await fails(
      as("ownerA", "insert into wallets (organization_id, provider, alias) values ($1, 'uala', 'x')", [orgs.a]),
      /plan_provider_not_allowed/
    );
    await fails(
      as("ownerA", "insert into wallets (organization_id, provider, alias) values ($1, 'mercado_pago', 'x')", [orgs.a]),
      /plan_limit_wallets/
    );
  });
});

describe("perfiles y cajeros", () => {
  it("cada comercio ve solo su equipo; el superadmin ve todos", async () => {
    const own = await as("ownerA", "select id from profiles where full_name like 'TEST%'");
    assert.deepEqual(own.map((r) => r.id).sort(), [users.ownerA, users.cajeroA].sort());
    const all = await as("superadmin", "select id from profiles where full_name like 'TEST%'");
    assert.equal(all.length, 5);
  });

  it("un usuario sin perfil no se lo puede crear (ni como superadmin)", async () => {
    for (const [role, org] of [["superadmin", "plataforma"], ["owner", "a"], ["owner", "b"]]) {
      await fails(
        as(
          "nuevo",
          "insert into profiles (id, organization_id, full_name, role) values ($1, $2, 'TEST x', $3)",
          [users.nuevo, orgs[org], role]
        ),
        /row-level security/,
        role
      );
    }
  });

  it("nadie se cambia el rol ni el comercio", async () => {
    const blocked = /row-level security|profile_change_not_allowed/;
    await fails(as("cajeroA", "update profiles set role = 'owner' where id = $1", [users.cajeroA]), blocked);
    await fails(as("ownerA", "update profiles set role = 'superadmin' where id = $1", [users.ownerA]), blocked);
    await fails(as("ownerA", "update profiles set role = 'owner' where id = $1", [users.cajeroA]), blocked);
    await fails(
      as("cajeroA", "update profiles set organization_id = $1 where id = $2", [orgs.b, users.cajeroA]),
      blocked
    );
  });

  it("un usuario suspendido no se reactiva solo", async () => {
    await q("savepoint suspendido");
    try {
      await q("update profiles set status = 'inactive' where id = $1", [users.cajeroA]);
      await fails(
        as("cajeroA", "update profiles set status = 'active' where id = $1", [users.cajeroA]),
        /profile_change_not_allowed/
      );
      await fails(
        as("ownerA", "update profiles set status = 'inactive' where id = $1", [users.ownerA]),
        /profile_change_not_allowed/,
        "el owner tampoco cambia su propio estado"
      );
    } finally {
      await q("rollback to savepoint suspendido");
    }
  });

  it("el owner suspende y reactiva a sus cajeros", async () => {
    await q("savepoint suspension");
    try {
      for (const status of ["inactive", "active"]) {
        const rows = await as(
          "ownerA",
          "update profiles set status = $1 where id = $2 returning id",
          [status, users.cajeroA]
        );
        assert.equal(rows.length, 1, status);
      }
    } finally {
      await q("rollback to savepoint suspension");
    }
  });

  it("un usuario puede editar sus propios datos", async () => {
    const rows = await as(
      "cajeroA",
      "update profiles set full_name = 'TEST cajero renombrado' where id = $1 returning id",
      [users.cajeroA]
    );
    assert.equal(rows.length, 1);
  });

  it("el cajero no administra a otros cajeros", async () => {
    assert.equal(
      (await as("cajeroA", "delete from profiles where id = $1 returning id", [users.ownerA])).length,
      0
    );
  });

  it("el owner no toca cajeros de otro comercio ni a otros owners", async () => {
    assert.equal(
      (await as("ownerA", "update profiles set shift = 'x' where id = $1 returning id", [users.cajeroB])).length,
      0
    );
    assert.equal(
      (await as("ownerA", "delete from profiles where id = $1 returning id", [users.cajeroB])).length,
      0
    );
    assert.equal(
      (await as("ownerA", "update profiles set shift = 'x' where id = $1 returning id", [users.ownerB])).length,
      0
    );
  });

  it("el owner solo da de alta cajeros, y respeta el límite del plan", async () => {
    await fails(
      as(
        "ownerA",
        "insert into profiles (id, organization_id, full_name, role) values ($1, $2, 'TEST x', 'owner')",
        [users.cajeroExtra, orgs.a]
      ),
      /row-level security/
    );
    // El plan permite 1 cajero y el comercio A ya tiene uno.
    await fails(
      as(
        "ownerA",
        "insert into profiles (id, organization_id, full_name, role) values ($1, $2, 'TEST x', 'employee')",
        [users.cajeroExtra, orgs.a]
      ),
      /plan_limit_employees/
    );
  });

  it("el owner puede dar de baja a su cajero", async () => {
    await q("savepoint baja"); // se deshace: los tests siguientes usan a cajeroA
    try {
      const rows = await as("ownerA", "delete from profiles where id = $1 returning id", [users.cajeroA]);
      assert.equal(rows.length, 1);
    } finally {
      await q("rollback to savepoint baja");
    }
  });
});

describe("comercios y planes", () => {
  it("cada comercio ve solo el suyo; el superadmin ve todos", async () => {
    const own = await as("ownerA", "select id from organizations where name like 'TEST%'");
    assert.deepEqual(own.map((r) => r.id), [orgs.a]);
    const all = await as("superadmin", "select id from organizations where name like 'TEST%'");
    assert.equal(all.length, 3);
  });

  it("solo el owner edita su comercio, y no puede cambiarse el plan", async () => {
    assert.equal(
      (await as("cajeroA", "update organizations set name = 'x' where id = $1 returning id", [orgs.a])).length,
      0
    );
    assert.equal(
      (await as("ownerA", "update organizations set name = 'TEST renombrado' where id = $1 returning id", [orgs.a])).length,
      1
    );
    const [other] = await q("select id from plans where id <> $1 limit 1", [plan.id]);
    await fails(
      as("ownerA", "update organizations set plan_id = $1 where id = $2", [other.id, orgs.a]),
      /plan_change_not_allowed/
    );
  });

  it("nadie da de alta comercios por la API (solo el server)", async () => {
    for (const user of ["nuevo", "ownerA", "superadmin"]) {
      await fails(
        as(user, "insert into organizations (name) values ('TEST alta')"),
        /row-level security/,
        user
      );
    }
  });

  it("los usuarios logueados leen los planes pero no los editan", async () => {
    assert.ok((await as("cajeroA", "select id from plans")).length > 0);
    assert.equal(
      (await as("ownerA", "update plans set max_wallets = 99 where id = $1 returning id", [plan.id])).length,
      0
    );
  });
});

describe("eventos de integración", () => {
  it("solo el superadmin los lee", async () => {
    assert.equal(
      (await as("superadmin", "select id from integration_events where message = 'TEST fallo'")).length,
      1
    );
    for (const user of ["ownerA", "cajeroA"]) {
      assert.equal((await as(user, "select id from integration_events")).length, 0, user);
    }
  });
});
