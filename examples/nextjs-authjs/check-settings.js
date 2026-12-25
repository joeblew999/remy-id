// The settings, checked once when the server starts (instrumentation.js), not when the app is built.
const REQUIRED = [
  "REMY_ID_ISSUER",
  "REMY_ID_CLIENT_ID",
  "REMY_ID_CLIENT_SECRET",
  "AUTH_SECRET",
  "AUTH_URL",
];
const THIS_MACHINE = new Set(["localhost", "127.0.0.1", "[::1]"]);

function stop(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

for (const name of REQUIRED) {
  if (!process.env[name]?.trim()) {
    stop(`Set ${name} before starting the app (see README.md).`);
  }
}

// Auth.js talks to any issuer over plain http. An http issuer is a Remy ID running on your own
// machine for development, so this app accepts one only there.
const issuer = new URL(process.env.REMY_ID_ISSUER.trim());
if (issuer.protocol !== "https:" && !THIS_MACHINE.has(issuer.hostname)) {
  stop("REMY_ID_ISSUER must start with https:// unless Remy ID runs on this machine.");
}
