// Types of scripts/local-host-login.mjs, for the typechecked client/e2e files that import it.

export function isLoopbackServer(server: string): boolean;

export function hostConfigHome(server: string, env?: Record<string, string | undefined>): string;

export function hostConfigPath(server: string, env?: Record<string, string | undefined>): string;

export function localHostLogin(options: {
  server: string;
  configPath?: string;
}): Promise<{ configPath: string; minted: boolean }>;

export function ownerRefusal(output: string, db: string, server: string): string | null;

export function bareLoopbackAdvice(server: string): string | null;
