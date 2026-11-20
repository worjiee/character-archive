import "dotenv/config";

type Environment = Record<string, string | undefined>;

export function requireExplicitEnv(
  name: string,
  environment: Environment = process.env,
): string {
  const value = environment[name]?.trim();
  if (!value) {
    throw new Error(`${name} must be explicitly configured.`);
  }
  return value;
}

export function requireDatabaseUrl(environment: Environment = process.env): string {
  return requireExplicitEnv("DATABASE_URL", environment);
}
