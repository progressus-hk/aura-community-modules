declare module "@aura/app-sdk" {
  import type { AuraSdkLike } from "./host/aura-client-host";
  export function connectAuraAppSdk(): AuraSdkLike;
  export function createAuraClient(): AuraSdkLike;
}
