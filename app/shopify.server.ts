import "./lib/env.server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import { ApiVersion, AppDistribution, shopifyApp } from "@shopify/shopify-app-react-router/server";

import db from "./db.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY!,
  apiSecretKey: process.env.SHOPIFY_API_SECRET!,
  apiVersion: ApiVersion.January25,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL!,
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(db),
  distribution: AppDistribution.AppStore,
  // Webhook subscriptions live in shopify.app.toml only (app-specific
  // subscriptions, applied by `shopify app deploy`). Registering the same
  // topics per shop in afterAuth as well would deliver each event twice.
  // Token exchange (the embedded auth strategy) is the package default.
  // Apps created on or after 2026-12-01 must use expiring offline tokens.
  // The package stores the refresh token with the session and renews the
  // access token when it is within 5 minutes of expiry, for both
  // authenticate.admin and unauthenticated.admin. Shops installed before
  // this flag keep their non-expiring token until they reinstall.
  future: {
    expiringOfflineAccessTokens: true,
  },
});

export default shopify;
export const apiVersion = ApiVersion.January25;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const sessionStorage = shopify.sessionStorage;
