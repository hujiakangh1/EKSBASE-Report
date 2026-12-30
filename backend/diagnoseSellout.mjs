// Read-only SQLite diagnosis; does not import the application or start sync jobs.
// Usage: node diagnoseSellout.mjs --db C:/apps/eksbase/backend/data/kingdee.db --from 2026-10-14 --to 2026-10-19
import { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";

function calendarDate(value, name) {
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "") ||
      Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`--${name} must be a valid YYYY-MM-DD date.`);
  }
  return value;
}

function main() {
  const { values } = parseArgs({ options: {
    db: { type: "string" }, from: { type: "string" }, to: { type: "string" },
  } });
  if (!values.db) throw new Error("--db must name an existing production database or a consistent SQLite backup.");
  const from = calendarDate(values.from, "from");
  const to = calendarDate(values.to, "to");
  if (from > to) throw new Error("--from must not be after --to.");

  // Resolve first: a misspelled path must never create an empty database.
  const databasePath = realpathSync(values.db);
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; BEGIN;");
    for (const table of ["serial_main_file", "sellout_live_serial", "serial_sync_log"]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) {
        throw new Error(`Required table missing: ${table}. Check the deployed version and database path.`);
      }
    }

    const daily = db.prepare(`
      SELECT date(s.sales_time) AS salesDate,
        COUNT(*) AS allOrganizationsLocal,
        SUM(s.organization_code = '110') AS organization110Local,
        SUM(s.organization_code = '110' AND s.stock_status = 'Warehouse Delivery') AS warehouseDeliveryLocal,
        SUM(s.organization_code = '110' AND s.stock_status = 'Warehouse Delivery'
            AND l.serial_number IS NOT NULL) AS reportEligibleBeforeUserScope,
        SUM(s.organization_code = '110' AND s.stock_status = 'Warehouse Delivery'
            AND l.serial_number IS NULL) AS excludedByLiveSnapshot
      FROM serial_main_file s
      LEFT JOIN sellout_live_serial l
        ON l.serial_number = s.serial_number AND l.organization_code = s.organization_code
      WHERE date(s.sales_time) >= date(?) AND date(s.sales_time) <= date(?)
      GROUP BY date(s.sales_time) ORDER BY salesDate
    `).all(from, to);
    const totals = daily.reduce((result, row) => {
      for (const key of Object.keys(row)) {
        if (key !== "salesDate") result[key] = (result[key] || 0) + Number(row[key] || 0);
      }
      return result;
    }, {
      allOrganizationsLocal: 0, organization110Local: 0, warehouseDeliveryLocal: 0,
      reportEligibleBeforeUserScope: 0, excludedByLiveSnapshot: 0,
    });

    const statusBreakdown = db.prepare(`
      SELECT s.organization_code AS organizationCode, s.stock_status AS stockStatus,
        COUNT(*) AS quantity
      FROM serial_main_file s
      WHERE date(s.sales_time) >= date(?) AND date(s.sales_time) <= date(?)
      GROUP BY s.organization_code, s.stock_status ORDER BY quantity DESC
    `).all(from, to);
    const latestWarehouseDeliverySuccess = db.prepare(`
      SELECT id, sync_type AS syncType, from_date AS fromDate, to_date AS toDate,
        started_at AS startedAt, completed_at AS completedAt, total_fetched AS totalFetched,
        total_saved AS totalSaved, pages_processed AS pagesProcessed
      FROM serial_sync_log
      WHERE sync_type = 'serial-sync-warehouse-delivery' AND status = 'success'
        AND COALESCE(from_date, '') = '' AND COALESCE(to_date, '') = ''
      ORDER BY id DESC LIMIT 1
    `).get() || null;
    const recentSyncs = db.prepare(`
      SELECT id, sync_type AS syncType, from_date AS fromDate, to_date AS toDate,
        started_at AS startedAt, completed_at AS completedAt, status,
        pages_processed AS pagesProcessed, total_fetched AS totalFetched,
        total_saved AS totalSaved, error_message AS errorMessage
      FROM serial_sync_log ORDER BY id DESC LIMIT 20
    `).all();
    const dateHealth = db.prepare(`
      SELECT MAX(sales_time) AS latestStoredSalesTime,
        SUM(CASE WHEN TRIM(COALESCE(sales_time, '')) <> '' AND date(sales_time) IS NULL
            THEN 1 ELSE 0 END) AS unparseableNonemptySalesTimes
      FROM serial_main_file WHERE organization_code = '110'
    `).get();

    console.log(JSON.stringify({
      databasePath, generatedAt: new Date().toISOString(), from, to, totals, daily,
      statusBreakdown, dateHealth, latestWarehouseDeliverySuccess, recentSyncs,
      interpretation: [
        "Counts use the same SQLite date() and inclusive end date as Sales Date reports.",
        "reportEligibleBeforeUserScope excludes no district, region, promoter or search scope.",
        "excludedByLiveSnapshot counts local Warehouse Delivery records hidden by the current snapshot.",
        "Local counts cannot identify Kingdee serials that have never been synchronized; compare a Kingdee export if needed.",
        "A failed sync can leave updated detail rows with the previous live snapshot. Failed-log counts are reset to zero by the application.",
      ],
    }, null, 2));
  } finally {
    db.close();
  }
}

try {
  main();
} catch (error) {
  console.error(`Sell-out diagnosis failed: ${error.message}`);
  process.exitCode = 1;
}
