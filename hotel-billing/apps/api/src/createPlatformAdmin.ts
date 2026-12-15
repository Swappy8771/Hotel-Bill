// Usage: npm run create-admin -- you@company.com "Full Name" super_admin 'a-long-password'
import { createPlatformUser, PLATFORM_ROLES, type PlatformRole } from "./platformAuth.js";
import { closePools } from "./db.js";

const [email, name, role, password] = process.argv.slice(2);
if (!email || !name || !role || !password || !PLATFORM_ROLES.includes(role as PlatformRole)) {
  console.error(`Usage: npm run create-admin -- <email> "<full name>" <${PLATFORM_ROLES.join("|")}> <password, 12+ chars>`);
  process.exit(1);
}
createPlatformUser({ email, fullName: name, role: role as PlatformRole, password })
  .then((r) => {
    console.log("Platform user created. Add this to an authenticator app (shown only once):");
    console.log("2FA secret:", r.totpSecret);
    console.log("otpauth URL:", r.otpauthUrl);
  })
  .catch((e) => { console.error(e.message); process.exitCode = 1; })
  .finally(closePools);
