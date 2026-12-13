import { requireAcpx } from "./require-acpx.ts";

/** VM images are verified before launch, not while registering the extension. */
export function requireRuntime(env: NodeJS.ProcessEnv = process.env): void {
	requireAcpx(env);
}
