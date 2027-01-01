declare module "@aura/app-sdk" {
  import type { AuraSdkLike } from "./host/aura-client-host";
  export const aura: AuraSdkLike;
  export function connectAuraAppSdk(): Promise<AuraSdkLike>;
  export function createAuraClient(): AuraSdkLike;
}
