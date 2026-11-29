import fs from "fs";
import type { RedisOptions } from "ioredis";
import { env } from "./env.js";

function buildTlsOptions(): RedisOptions["tls"] {
  if (!env.REDIS_TLS) {
    return undefined;
  }

  if (env.REDIS_CA_CERT_PATH) {
    return {
      ca: fs.readFileSync(env.REDIS_CA_CERT_PATH, "utf8"),
    };
  }

  return {};
}

export const redisConnectionOptions: RedisOptions = {
  host: env.REDIS_HOST,
  port: env.REDIS_PORT,
  username: env.REDIS_USERNAME,
  password: env.REDIS_PASSWORD || undefined,
  tls: buildTlsOptions(),
};
