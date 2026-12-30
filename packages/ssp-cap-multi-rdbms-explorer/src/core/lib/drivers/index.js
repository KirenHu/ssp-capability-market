/**
 * Driver factory (compliance-hardened: oracle and postgres drivers permanently removed).
 */
import { sanitizeError } from "../config.js";

const BLOCKED_DRIVERS = new Set(["oracle", "oracledb", "postgres", "postgresql", "pg"]);

export async function openDriver(connection) {
  const driver = String(connection?.driver || "").toLowerCase();
  if (BLOCKED_DRIVERS.has(driver)) {
    const err = new Error(`Driver "${driver}" is permanently disabled due to open-source license compliance policy (R1).`);
    err.code = "E_DRIVER_BLOCKED_COMPLIANCE";
    throw err;
  }
  try {
    switch (driver) {
      case "sqlite": {
        const { open } = await import("./sqlite.js");
        return await open(connection);
      }
      case "mysql": {
        const { open } = await import("./mysql.js");
        return await open(connection);
      }
      case "sqlserver": {
        const { open } = await import("./sqlserver.js");
        return await open(connection);
      }
      default: {
        const err = new Error(`Unsupported database driver: "${driver}". Supported drivers: sqlite, mysql, sqlserver.`);
        err.code = "E_UNSUPPORTED_DRIVER";
        throw err;
      }
    }
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") {
      const pkgMap = { mysql: "mysql2", sqlserver: "mssql" };
      const pkg = pkgMap[driver] || driver;
      throw new Error(`The ${driver} driver requires optional runtime adapter "${pkg}" which is not bundled in this offline package.`);
    }
    throw new Error(sanitizeError(error, connection));
  }
}
