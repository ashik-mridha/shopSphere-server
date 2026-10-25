// Usage:
//   npm run catalog:import -- --dry-run     show what would change, write nothing
//   npm run catalog:import                  upsert categories + products by slug (never deletes anything)
//   npm run catalog:import -- --prune       also ARCHIVE products that are not in the catalog (status: "archived", no hard delete)
//   npm run catalog:reset                   same as `import --prune`
import { connectDB, closeDB } from "../config/database.js";
import { env } from "../config/env.js";
import { importCatalog } from "../lib/catalog.js";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run");
const prune = args.has("--prune");

const list = (label, items, fmt = String) => {
    console.log(`  ${label}: ${items.length}${items.length ? "  " + items.map(fmt).join(", ") : ""}`);
};

console.log(`Database: ${env.dbName}${dryRun ? "   (DRY RUN: nothing will be written)" : ""}${prune ? "   (--prune)" : ""}`);

const db = await connectDB({ indexes: !dryRun });
try {
    const r = await importCatalog(db, { dryRun, prune });

    console.log("\nCategories");
    list(dryRun ? "would insert" : "inserted", r.categories.inserted);
    list(dryRun ? "would update" : "updated", r.categories.updated, (u) => `${u.slug}[${u.fields.join(",")}]`);
    list("unchanged", r.categories.unchanged);

    console.log("\nProducts");
    list(dryRun ? "would insert" : "inserted", r.products.inserted);
    list(dryRun ? "would update" : "updated", r.products.updated, (u) => `${u.slug}[${u.fields.join(",")}]`);
    list("unchanged", r.products.unchanged);

    console.log(`\nNot part of the catalog (old dummy / legacy / draft): ${r.outside.length}`);
    r.outside.slice(0, 40).forEach((p) => console.log(`  - ${p.title} [${p.reason}${p.referenced ? "; referenced by orders/reviews" : ""}]`));
    if (r.outside.length > 40) console.log(`  ... and ${r.outside.length - 40} more`);

    if (prune) {
        console.log(dryRun ? `\n--prune would archive ${r.wouldArchive} product(s) (status "archived", nothing deleted).` : `\nArchived ${r.archived} product(s) (status "archived", nothing deleted).`);
    } else if (r.outside.length) {
        console.log('Nothing was changed for them. Re-run with --prune to archive them (soft, reversible).');
    }

    if (r.totals) console.log(`\nDatabase now has ${r.totals.categories} categories and ${r.totals.activeProducts} active products.`);
} catch (error) {
    console.error(error.validation ? error.message : error);
    process.exitCode = 1;
} finally {
    await closeDB();
}
