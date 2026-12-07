/**
 * Import HR's "Employee Device Information" Google Sheet into Assigned Devices
 * (internal portal → /devices).
 *
 * The sheet's columns: Employee Name, Device Type, Model, Model Number, Serial Number,
 * IMEI Number, IMEI Number 2, Storage. Section-title rows ("iPhones", "Mac Books") and
 * rows with a name but no device are skipped and listed.
 *
 * Matching an employee (never guessed):
 *   1. the full name, case/space-insensitive, against every user;
 *   2. else a user whose name STARTS with the sheet name (sheet often has first names only);
 *   3. else a user whose name CONTAINS it.
 *   Each step counts only when it finds exactly ONE user. Anything else is listed as
 *   unmatched / ambiguous with the closest names, and skipped. Fix it with
 *   --map "Sheet Name=email@x.com" (repeatable) and re-run.
 *   Text in brackets is moved to the device notes: "Aslam(Wife)" → name "Aslam", note "Wife".
 *
 * Re-run safe: a row whose serial number is already on an active device is skipped.
 *
 * Usage (from packages/db, so DATABASE_URL comes from its .env):
 *   curl -sL 'https://docs.google.com/spreadsheets/d/<id>/export?format=csv&gid=<gid>' -o /tmp/devices.csv
 *   npx tsx ../../scripts/import-devices-sheet.ts --file /tmp/devices.csv              # dry run
 *   npx tsx ../../scripts/import-devices-sheet.ts --file /tmp/devices.csv --apply      # local DB
 *   npx tsx ../../scripts/import-devices-sheet.ts --file /tmp/devices.csv --apply --confirm-prod
 */
import fs from "fs";
import { prisma } from "@dashmani/db";

const APPLY = process.argv.includes("--apply");
const CONFIRM_PROD = process.argv.includes("--confirm-prod");

function argValues(flag: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => { if (a === flag && process.argv[i + 1]) out.push(process.argv[i + 1]); });
  return out;
}

/** Minimal RFC 4180 CSV parser (quoted fields, "" escapes, CRLF). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

function levenshtein(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

/** "iPhone" → PHONE, "Mac Book" → LAPTOP; anything else → OTHER (listed). */
function deviceType(raw: string, model: string): "PHONE" | "LAPTOP" | "TABLET" | "OTHER" {
  const s = norm(`${raw} ${model}`);
  if (/\biphone\b|\bphone\b/.test(s)) return "PHONE";
  if (/\bipad\b|\btablet\b/.test(s)) return "TABLET";
  if (/\bmac ?book\b|\blaptop\b/.test(s)) return "LAPTOP";
  return "OTHER";
}

/** "Mac Book Air" → "MacBook Air" (Apple's spelling); other models as written. */
const tidyModel = (m: string) => m.trim().replace(/\s+/g, " ").replace(/\bMac Book\b/gi, "MacBook");

async function main() {
  const file = argValues("--file")[0];
  if (!file) { console.error("Pass --file <path to the sheet exported as CSV>."); process.exit(1); }

  const dbUrl = process.env.DATABASE_URL ?? "";
  const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(dbUrl);
  if (APPLY && !isLocal && !CONFIRM_PROD) {
    console.error("Refusing to write to a non-local database without --confirm-prod.");
    process.exit(1);
  }

  const rows = parseCsv(fs.readFileSync(file, "utf8"));
  const header = (rows.shift() ?? []).map((h) => norm(h));
  const col = (name: string) => header.indexOf(name);
  const C = {
    name: col("employee name"), type: col("device type"), model: col("model"), modelNumber: col("model number"),
    serial: col("serial number"), imei1: col("imei number"), imei2: col("imei number 2"), storage: col("storage"),
  };
  if (Object.values(C).some((i) => i < 0)) {
    console.error("Unexpected columns:", header);
    process.exit(1);
  }

  const users = await prisma.user.findMany({ select: { id: true, name: true, email: true, status: true } });
  const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
  const overrides = new Map<string, (typeof users)[number]>();
  for (const m of argValues("--map")) {
    const [name, email] = m.split("=").map((s) => s.trim());
    const u = byEmail.get((email ?? "").toLowerCase());
    if (!u) { console.error(`--map: no user with email "${email}"`); process.exit(1); }
    overrides.set(norm(name), u);
  }

  function findUser(name: string) {
    const n = norm(name);
    const o = overrides.get(n);
    if (o) return { user: o, how: "--map" };
    for (const [how, test] of [
      ["exact", (u: string) => u === n],
      ["starts with", (u: string) => u.startsWith(n + " ")],
      ["contains", (u: string) => ` ${u} `.includes(` ${n} `)],
    ] as const) {
      const hits = users.filter((u) => test(norm(u.name)));
      if (hits.length === 1) return { user: hits[0], how };
      if (hits.length > 1) return { ambiguous: hits };
    }
    const near = users
      .map((u) => ({ u, d: levenshtein(n, norm(u.name)) }))
      .sort((a, b) => a.d - b.d).slice(0, 3).filter((x) => x.d <= 4).map((x) => x.u);
    return { near };
  }

  const existingSerials = new Set(
    (await prisma.assignedDevice.findMany({ where: { returnedAt: null, serialNumber: { not: null } }, select: { serialNumber: true } }))
      .map((d) => (d.serialNumber ?? "").toUpperCase()),
  );

  const toCreate: any[] = [];
  const skipped: string[] = [];
  const unmatched: string[] = [];
  const v = (r: string[], i: number) => (r[i] ?? "").trim();

  for (const r of rows) {
    const rawName = v(r, C.name);
    const model = v(r, C.model);
    const serial = v(r, C.serial);
    if (!rawName && !v(r, C.type)) { if (model) skipped.push(`section title "${model}"`); continue; }
    if (!v(r, C.type) && !model && !serial) { skipped.push(`${rawName}: no device in the sheet`); continue; }

    const note = (rawName.match(/\(([^)]*)\)/)?.[1] ?? "").trim();
    const name = rawName.replace(/\([^)]*\)/g, "").trim();
    const label = `${rawName} — ${model || v(r, C.type)} ${serial ? `(${serial})` : ""}`.trim();

    if (serial && existingSerials.has(serial.toUpperCase())) { skipped.push(`${label}: already on the devices page`); continue; }

    const found = findUser(name);
    if (!("user" in found) || !found.user) {
      if ("ambiguous" in found && found.ambiguous) {
        unmatched.push(`${label}: AMBIGUOUS — ${found.ambiguous.map((u) => `${u.name} <${u.email}>`).join(", ")}`);
      } else {
        const near = "near" in found && found.near?.length ? ` — closest: ${found.near.map((u) => `${u.name} <${u.email}>`).join(", ")}` : "";
        unmatched.push(`${label}: NO MATCH${near}`);
      }
      continue;
    }

    const type = deviceType(v(r, C.type), model);
    toCreate.push({
      label: `${label} → ${found.user.name} <${found.user.email}> [${found.how}${found.user.status !== "ACTIVE" ? `, ${found.user.status}` : ""}]`,
      data: {
        employeeId: found.user.id,
        type,
        brand: /iphone|ipad|mac/i.test(`${v(r, C.type)} ${model}`) ? "Apple" : "Other",
        model: tidyModel(model || v(r, C.type)),
        modelNumber: v(r, C.modelNumber) || null,
        serialNumber: serial || null,
        imei1: v(r, C.imei1) || null,
        imei2: v(r, C.imei2) || null,
        storage: v(r, C.storage) || null,
        condition: "Good",
        notes: note || null,
      },
    });
    if (serial) existingSerials.add(serial.toUpperCase());
  }

  console.log(`\nDatabase: ${isLocal ? "LOCAL" : "NON-LOCAL"}\n`);
  console.log(`Will add (${toCreate.length}):`);
  toCreate.forEach((t) => console.log(`  + ${t.label}`));
  console.log(`\nNot matched to an employee (${unmatched.length}) — fix with --map "Sheet Name=email":`);
  unmatched.forEach((s) => console.log(`  ? ${s}`));
  console.log(`\nSkipped (${skipped.length}):`);
  skipped.forEach((s) => console.log(`  - ${s}`));

  if (!APPLY) {
    console.log(`\nDry run. Nothing written. Re-run with --apply${isLocal ? "" : " --confirm-prod"} to add ${toCreate.length} devices.`);
    return;
  }
  for (const t of toCreate) await prisma.assignedDevice.create({ data: t.data });
  console.log(`\nAdded ${toCreate.length} devices.`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
