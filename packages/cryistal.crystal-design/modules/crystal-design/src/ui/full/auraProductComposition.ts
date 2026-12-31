/**
 * Local-only, zero-cloud-auth `ProductComposition` for running Crystal's
 * full `@repo/product` editor inside an Aura Space iframe.
 *
 * Implements Crystal's exact `BrowserAuthSession` contract so `ProductApp`
 * renders behind the auth boundary immediately with zero network calls.
 *
 * Licensed under GNU AGPL-3.0-only.
 */

import { WORKSPACE_SUBPROTOCOLS } from "@repo/api-contracts";
import type { ProductComposition } from "@repo/product/composition";
import { createProductServices } from "@repo/product/createProductServices";
import { getClientHost } from "@repo/product/platform";

const AURA_LOCAL_USER_ID = "aura-space-designer";

const authenticatedSnapshot = Object.freeze({
  status: "authenticated" as const,
  principal: Object.freeze({
    userId: AURA_LOCAL_USER_ID,
    sessionId: "aura-local-session",
    email: "local@aura.space",
    roles: Object.freeze(["user" as const]),
  }),
  expiresAt: Number.MAX_SAFE_INTEGER,
  refreshAfter: Number.MAX_SAFE_INTEGER,
  providers: Object.freeze([]),
});

const localAuthorization = Object.freeze({
  credential: "aura-local",
  credentials: "include" as const,
  headers: Object.freeze({ "x-crystal-csrf": "aura-local" }),
});

export function createAuraProductComposition(): ProductComposition {
  const localSession = Object.freeze({
    getSnapshot: () => authenticatedSnapshot,
    getProviders: () => [],
    subscribe: () => () => undefined,
    hasVerifiedCookieSession: async () => false,
    bootstrap: async () => undefined,
    refresh: async () => undefined,
    establish: async () => undefined,
    signOut: async () => undefined,
    getRequestAuthorization: async () => localAuthorization,
    requireRequestAuthorization: () => localAuthorization,
    reauthorize: async () => null,
    requireRealtimeProtocols: async () =>
      [WORKSPACE_SUBPROTOCOLS.cookie.current, "aura-local"] as const,
    reauthorizeRealtimeProtocols: async () => null,
    invalidate: () => undefined,
  });

  const localAuth = {
    session: localSession,
    api: {
      signIn: async () => {
        throw new Error("Cloud sign-in is disabled inside Aura Code Module.");
      },
      signUp: async () => {
        throw new Error("Cloud sign-up is disabled inside Aura Code Module.");
      },
      signOut: async () => undefined,
      requestPasswordReset: async () => undefined,
      confirmPasswordReset: async () => undefined,
      confirmEmail: async () => undefined,
      resendConfirmation: async () => undefined,
    },
    access: {
      read: async () => ({
        schemaVersion: 1 as const,
        userId: AURA_LOCAL_USER_ID,
        edition: "free" as const,
        revision: "aura-local-1",
      }),
    },
  } as unknown as ProductComposition["auth"];

  return {
    screens: {},
    auth: localAuth,
    createServices: (context, queryClient) =>
      createProductServices({
        context,
        queryClient,
        session: localAuth.session,
        localLibraryHost: getClientHost().localLibrary,
      }),
  };
}
