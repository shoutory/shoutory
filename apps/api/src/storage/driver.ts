import type { StorageConfig } from "@shoutory/core/config";
import type { StorageDriver } from "@shoutory/core/storage";
import type { Logger } from "../logging/logger.js";
import { createFsDriver } from "./fs-driver.js";
import { createS3Driver } from "./s3-driver.js";

export function createStorageDriver(config: StorageConfig, logger?: Logger): StorageDriver {
  return config.driver === "fs" ? createFsDriver(config.dataDir) : createS3Driver(config, { logger });
}

/**
 * Where the erasure ledger and the other restore records live: their own folder on disk, so restoring the data folder
 * does not take them back; on S3 the same bucket, under their own prefixes.
 */
export function createLedgerDriver(config: StorageConfig, logger?: Logger): StorageDriver {
  return config.driver === "fs"
    ? createFsDriver(config.ledgerDir, { durable: true })
    : createS3Driver(config, { logger });
}
