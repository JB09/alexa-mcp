/**
 * Interactive login flow.  Run:  npm run auth
 *
 * Starts the local proxy, shows the URL, and waits for the login. After a
 * successful login a smoke test (device list) runs and the token is stored in
 * .auth/alexa.json.
 */
import { networkInterfaces } from "node:os";
import { defaultConfig, initAlexa } from "./alexa.js";
import { AUTH_PATH, hasAuth } from "./store.js";

function allLanIps(): string[] {
  const out: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) out.push(a.address);
    }
  }
  return out;
}

async function main() {
  const cfg = defaultConfig();
  cfg.logger = (msg: string) => console.error(`  ... ${msg}`);

  // The URL we print MUST use proxyOwnIp — alexa-cookie2 builds its redirect
  // URLs with it, and proxyOwnIp must byte-match the browser URL. Default
  // 127.0.0.1 = log in on THIS machine.
  const displayIp = cfg.proxyOwnIp;
  const lanIps = allLanIps();

  const alreadyAuthed = hasAuth();

  // Set but empty (the compose login service without ALEXA_MCP_PROXY_IP): the
  // login page would point at "http://:3456/" and never finish. Checked even
  // when a token exists: a re-login starts from the old, refused token, and
  // the library falls back to that same login page.
  if (!displayIp) {
    console.error(
      "ALEXA_MCP_PROXY_IP is empty. Set it to the LAN IP of the machine running the login " +
        "(the browser URL must be exactly http://<that IP>:" + cfg.proxyPort + "/), e.g.\n" +
        "  ALEXA_MCP_PROXY_IP=192.168.1.10 docker compose run --rm --service-ports alexa-mcp-auth",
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
    console.error(" 1. Open in your browser (ideally on THIS machine):");
    console.error("");
    console.error(`       http://${displayIp}:${cfg.proxyPort}/`);
    console.error("");
    console.error(" 2. Sign in with your Amazon account (including 2FA).");
    console.error(" 3. Your credentials go only to Amazon; the proxy only captures");
    console.error("    the session cookie + refreshToken afterwards.");
    console.error(` 4. Amazon then lists this login as "<your first name>'s ${cfg.deviceAppName}"`);
    console.error("    under Manage Your Content and Devices. Remove it there to sign out.");
    if (displayIp === "127.0.0.1" && lanIps.length) {
      console.error("");
      console.error(" Logging in from ANOTHER device? proxyOwnIp must match the browser");
      console.error(" URL — start it like this instead:");
      console.error(`   ALEXA_MCP_PROXY_IP=${lanIps[0]} npm run auth`);
    }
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
  console.error("Done. Start the server (npm start) or wire it up as an MCP. A server that is");
  console.error("already running switches to the new login by itself; no restart needed.");
  process.exit(0);
}

main().catch((err) => {
  console.error("Error:", err?.message ?? err);
  process.exit(1);
});
