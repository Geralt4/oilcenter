// Railway settings for the hosted preview (they replaced railway.json, which Railway retires on 2026-12-01).
// Railway never reads this file on deploy: `railway config apply` pushes it to the project.
// Workflow and safety rules: README.md → "Hosted preview (Railway)".
//
// This file describes the WHOLE project, and omitting something means deleting it. The volume,
// its mount and every variable must therefore stay listed, even though nothing about them is
// configured here. `railway config plan` must never show a "Delete" line or a change to
// web-volume-Q6Vy: that volume holds the shop database.
import { defineRailway, preserve, project, service, volume } from "railway/iac";

// preserve() keeps whatever value is stored on Railway, so secrets never enter git. For a
// variable that does not exist there yet it does nothing.
const keep = (...names: string[]) => Object.fromEntries(names.map((name) => [name, preserve()]));

export default defineRailway(() => {
  // SQLite database, admin uploads, e-mail outbox and backups.
  const webVolume = volume("web-volume-Q6Vy", {
    alerts: { usage: { "100": {}, "80": {}, "95": {} } },
    allowOnlineResize: true,
    region: "europe-west4-drams3a",
    sizeMB: 5000,
  });

  const web = service("web", {
    // Explicit, so a missing Dockerfile fails the build instead of falling back to Railpack.
    // The path defaults to ./Dockerfile.
    build: { builder: "DOCKERFILE" },
    // 180 s: the container migrates, seeds and patches the database before Next.js starts.
    healthcheck: "/api/health",
    healthcheckTimeout: 180,
    // `railway config migrate` drops the restart policy; the raw deploy block keeps it.
    deploy: { restartPolicyType: "ON_FAILURE", restartPolicyMaxRetries: 5 },
    replicas: { "europe-west4-drams3a": 1 },
    volumeMounts: { "/app/data": webVolume },
    // The three hostnames of the service, as `railway config pull --json` describes them (2026-12-06). A custom
    // domain cannot be registered from this file: add it on Railway first (DOMAIN.md), then list it here.
    // With CLI 5.77.2 and SDK 3.11.0 `railway config plan` does not compare domains: it shows no domain line
    // with or without this block, and none after a wrong port or a removed hostname here (tried 2026-12-06).
    // The block is for a version that does compare them, where a hostname missing from this file would be
    // deleted. A "Delete" line for a domain is a stop, like one for the volume: re-adding a domain costs a new
    // certificate, and Let's Encrypt blocks duplicates for a week.
    networking: {
      customDomains: {
        "oilcenter.gr": { port: 3000 },
        "www.oilcenter.gr": { port: 3000 },
      },
      serviceDomains: {
        "web-production-c64ee.up.railway.app": { port: 3000 },
      },
    },
    // Every variable of .env.example that can be set on Railway, whether or not it is set today.
    // A variable that is set there but missing here is DELETED by the next apply — losing
    // SITE_PASSWORD that way would silently open the pre-launch password gate. DATABASE_URL and
    // DATA_DIR are not listed: they come from the Dockerfile's ENV, not from service variables.
    env: keep(
      "PORT",
      "ADMIN_EMAIL",
      "ADMIN_PASSWORD",
      "AUTH_SECRET",
      "SITE_URL",
      "SITE_USER",
      "SITE_PASSWORD",
      "COMMERCE_ENABLED",
      "TRUSTED_PROXY_HOPS",
      "DATABASE_AUTH_TOKEN",
      "B2_KEY_ID",
      "B2_APP_KEY",
      "B2_BUCKET",
      "BACKUP_ENCRYPTION_KEY",
      "RESEND_API_KEY",
      "SMTP_HOST",
      "SMTP_PORT",
      "SMTP_SECURE",
      "SMTP_USER",
      "SMTP_PASS",
      "MAIL_FROM",
      "ORDERS_NOTIFY_EMAIL",
      "VIVA_ENV",
      "VIVA_CLIENT_ID",
      "VIVA_CLIENT_SECRET",
      "VIVA_SOURCE_CODE",
      "VIVA_MERCHANT_ID",
      "VIVA_API_KEY",
      "VIVA_WEBHOOK_IPS",
      "STRIPE_SECRET_KEY",
      "STRIPE_WEBHOOK_SECRET",
    ),
  });

  return project("oilcenter", {
    resources: [web, webVolume],
  });
});
