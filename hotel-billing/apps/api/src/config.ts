function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}
export const config = {
  ownerUrl: () => need("DATABASE_OWNER_URL"),
  appUrl: () => need("DATABASE_APP_URL"),
  port: Number(process.env.PORT ?? 3000),
  baseDomain: process.env.BASE_DOMAIN ?? "localhost",
};
