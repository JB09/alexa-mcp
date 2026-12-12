/**
 * One-time Amazon login, run on the Docker host as LOGIN_COMMAND:
 *
 *   docker run --rm -it -v alexa-mcp-data:/data -p <host LAN IP>:3456:3456 \
 *     -e ALEXA_MCP_PROXY_IP=<host LAN IP> ghcr.io/jb09/alexa-mcp:latest node dist/auth-cli.js
 *
 * Starts the login proxy, shows the URL, and waits for the login. After a
 * successful login a smoke test (device list) runs and the token is stored on
 * the alexa-mcp-data volume, where the running server picks it up.
 */
import { LOGIN_COMMAND, defaultConfig, initAlexa } from "./alexa.js";
import { AUTH_PATH, hasAuth } from "./store.js";

async function main() {
  const cfg = defaultConfig();
  cfg.logger = (msg: string) => console.error(`  ... ${msg}`);

  // The URL we print MUST use proxyOwnIp — alexa-cookie2 builds its redirect
  // URLs with it, and proxyOwnIp must byte-match the browser URL. Only the
  // Docker host's LAN IP works: unset, the config would fall back to
  // 127.0.0.1, which inside the container is the container itself.
  const displayIp = (process.env.ALEXA_MCP_PROXY_IP ?? "").trim();
  cfg.proxyOwnIp = displayIp;

  const alreadyAuthed = hasAuth();

  // Unset or empty: the login page would point at a URL no browser can reach
  // and never finish. Checked even when a token exists: a re-login starts from
  // the old, refused token, and the library falls back to that same page.
  if (!displayIp) {
    console.error(
      "ALEXA_MCP_PROXY_IP is not set. Set it to the Docker host's LAN IP " +
        "(the browser URL must be exactly http://<that IP>:" + cfg.proxyPort + "/), e.g.\n  " +
        LOGIN_COMMAND.replaceAll("<host LAN IP>", "192.168.1.10"),
    );
    process.exit(1);
  }

  console.error("");
  console.error("===============================================================");
  console.error(" alexa-mcp - login against " + cfg.amazonPage);
  console.error("===============================================================");
  if (alreadyAuthed) {
    console.error(` A token already exists (${AUTH_PATH}); trying it first.`);
    console.error(" If Amazon no longer accepts it, a login URL is printed below:");
    console.error(` open it (http://${displayIp}:${cfg.proxyPort}/) and sign in again.`);
  } else {
    console.error(" No token present -> proxy login.");
    console.error("");
    console.error(" 1. Open this in a browser on your network (not on a device with the Alexa app):");
    console.error("");
    console.error(`       http://${displayIp}:${cfg.proxyPort}/`);
    console.error("");
    console.error(" 2. Sign in with your Amazon account (including 2FA).");
    console.error(" 3. Your credentials go only to Amazon; the proxy only captures");
    console.error("    the session cookie + refreshToken afterwards.");
    console.error(` 4. Amazon then lists this login as "<your first name>'s ${cfg.deviceAppName}"`);
    console.error("    under Manage Your Content and Devices. Remove it there to sign out.");
    console.error("");
    console.error(" Waiting for login ... (abort with Ctrl+C)");
  }
  console.error("===============================================================");
  console.error("");

  const { alexa, fromStoredToken } = await initAlexa(cfg, /* interactive */ true);

  console.error(
    fromStoredToken
      ? "OK: token loaded from file - no login needed."
      : "OK: login successful - token saved.",
  );
  console.error(`OK: auth file: ${AUTH_PATH}`);

  // Smoke test: list devices.
  await new Promise<void>((res) => {
    alexa.getDevices((err: any, result: any) => {
      if (err) {
        console.error("FAILED: smoke test (getDevices):", err.message ?? err);
      } else {
        const devices = result?.devices ?? [];
        console.error(`OK: smoke test - ${devices.length} devices:`);
        for (const d of devices.slice(0, 20)) {
          console.error(`    - ${d.accountName}  [${d.deviceType}]`);
        }
        if (devices.length > 20) console.error(`    ... and ${devices.length - 20} more`);
      }
      res();
    });
  });

  console.error("");
  console.error("Done. Start the server with `docker compose up -d` if it is not running yet;");
  console.error("a running server switches to the new login by itself, no restart needed.");
  process.exit(0);
}

main().catch((err) => {
  console.error("Error:", err?.message ?? err);
  process.exit(1);
});
