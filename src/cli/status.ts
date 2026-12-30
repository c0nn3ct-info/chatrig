import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pc from "picocolors";
import { getBrokerDiagnostics } from "../browser/broker.js";
import { missingDisplayTools } from "../browser/login-display.js";
import {
  cliName, currentProvider, getHarnessPaths, inService, isMockBackendEnabled, needsRemoteDisplay,
  serviceName, SERVICES, type HarnessProvider,
} from "../config.js";
import { backendInScope } from "../backends.js";
import { readCachedModelsSync } from "../qwen/browser-backend.js";
import { signedInAccounts } from "../qwen/accounts.js";

interface StatusOptions {
  cdp?: string;
  offline?: boolean;
  check?: boolean;
  json?: boolean;
  headless?: boolean;
}

/** Whether the service itself said there is no sign-in, as opposed to a check that could not tell. */
function saysSignedOut(service: HarnessProvider, reason = ""): boolean {
  if (service === "qwen") return /^Tab is on login page|^HTTP 401 |unauthori[sz]ed/i.test(reason);
  // Gemini gives the same words for a page that has not finished loading.
  return service !== "gemini" && reason.startsWith("Sign in to ");
}

async function inspect(opts: StatusOptions) {
  const service = currentProvider();
  const paths = getHarnessPaths();
  const mock = isMockBackendEnabled();
  const diag = await getBrokerDiagnostics(paths.account, opts.cdp, opts.offline || mock);
  let chrome = opts.offline || mock ? "unchecked" : diag.alive ? "running" : "idle";
  let auth = mock ? "mock" : signedInAccounts().includes(paths.account) ? "saved" : "unknown";
  let ui: { checked: number; missing: string[] } | undefined;
  if (!mock && !opts.offline && (opts.check || opts.cdp || diag.alive)) {
    // Without --headless, CHATRIG_HEADLESS decides.
    const backend = backendInScope({ cdpUrl: opts.cdp, headless: opts.headless || undefined });
    try {
      const result = await backend.checkAuthStatus();
      auth = !result.authenticated
        ? result.signedOut || saysSignedOut(service, result.reason) ? "signed-out" : "unconfirmed"
        : service === "gemini" && result.reason ? "guest" : "authenticated";
      if (service === "qwen" && !result.authenticated && !diag.alive) {
        // Qwen reports connection failures as an auth result too.
        chrome = (await getBrokerDiagnostics(paths.account, opts.cdp)).alive ? "running" : "unreachable";
      } else {
        chrome = "running";
      }
      if (auth === "authenticated" && !readCachedModelsSync().fresh) await backend.listModels(true).catch(() => {});
      if ("checkUi" in backend && chrome === "running") {
        const checks = await backend.checkUi().catch(() => []);
        ui = { checked: checks.length, missing: checks.filter((c) => !c.ok).map((c) => c.name) };
      }
    } catch {
      // Provider errors can include URLs and page contents. Keep diagnostics safe to share.
      chrome = "unreachable";
      auth = "unconfirmed";
    } finally {
      await backend.close();
    }
  }
  const cached = readCachedModelsSync();
  const login = opts.cdp ? "external" : needsRemoteDisplay() ? "remote" : "desktop";
  const next = auth === "saved" ? `chatrig status ${service} --account ${paths.account} --check`
    : auth === "authenticated" || mock ? undefined : `chatrig login ${service} --account ${paths.account}`;
  return {
    service, account: paths.account, auth, chrome, login, next,
    home: paths.home, profile: paths.chromeProfileDir, executable: diag.chromeExecutable ?? null,
    models: { count: cached.models.length, fresh: cached.fresh }, ui,
  };
}

export async function status(service: HarnessProvider | undefined, opts: StatusOptions): Promise<void> {
  if (opts.offline && opts.check) throw new Error("Choose --offline or --check, not both.");
  const rows = [];
  for (const one of service ? [service] : SERVICES) rows.push(await inService(one, () => inspect(opts)));
  const missing = rows[0].login === "remote" ? missingDisplayTools() : [];
  // A web app the harness cannot drive fails the check as a missing sign-in does.
  if (opts.check && rows.some((row) => !["authenticated", "mock"].includes(row.auth) || row.ui?.missing.length)) process.exitCode = 1;
  if (opts.json) {
    console.log(JSON.stringify({ services: rows, missingLoginTools: missing }, null, 2));
    return;
  }
  for (const row of rows) {
    const auth = row.auth === "saved" ? "saved sign-in, not checked" : row.auth === "unknown" ? "no saved sign-in detected"
      : row.auth === "signed-out" ? "signed out" : row.auth;
    console.log(pc.bold(`${serviceName(row.service)} · ${row.account}`));
    console.log(`  ${row.auth === "authenticated" ? pc.green(auth) : pc.yellow(auth)} · Chrome ${row.chrome} · ${row.models.count} models (${row.models.fresh ? "fresh" : "fallback/stale"})`);
    if (row.next) console.log(`  ${row.next}`);
    if (row.ui) console.log(`  Web app: ${!row.ui.checked ? "not checked" : row.ui.missing.length ? "missing " + row.ui.missing.join(", ") : "all checks passed"}`);
    console.log(pc.dim(`  Profile: ${row.profile}`));
  }
  const first = rows[0];
  console.log(`\nChrome: ${opts.cdp ? "external CDP" : first.executable ?? "not found, set CHATRIG_CHROME_PATH"} · Login: ${first.login}`);
  if (missing.length) console.log(pc.yellow(`Missing ${missing.join(", ")}. On Debian or Ubuntu run: sudo apt install xvfb x11vnc`));
  if (!service) {
    // The built file is in dist/, the source of a dev run in src/cli/.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const built = path.resolve(here, "..", "bin", cliName());
    const launcher = fs.existsSync(built) ? built : path.resolve(here, "..", "..", "bin", cliName());
    console.log(`T3 Code · Local ACP command: ${launcher} acp`);
  }
}
