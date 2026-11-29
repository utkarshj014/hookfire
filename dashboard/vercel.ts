const API_PATHS = [
  "events",
  "deliveries",
  "metrics",
  "dlq",
  "endpoints",
  "demo",
  "webhook-test",
] as const;

const apiOrigin = process.env.API_ORIGIN?.trim().replace(/\/+$/, "");

if (process.env.VERCEL === "1" && !apiOrigin) {
  throw new Error("API_ORIGIN environment variable must be set on Vercel.");
}

const apiRewrites = apiOrigin
  ? API_PATHS.flatMap((prefix) => [
      { source: `/${prefix}`, destination: `${apiOrigin}/${prefix}` },
      {
        source: `/${prefix}/:path*`,
        destination: `${apiOrigin}/${prefix}/:path*`,
      },
    ])
  : [];

export const config = {
  rewrites: [...apiRewrites, { source: "/(.*)", destination: "/index.html" }],
};
