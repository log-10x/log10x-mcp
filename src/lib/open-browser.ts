/**
 * Cross-platform best-effort browser launcher for the sign-in page.
 *
 * Only an https URL on the Auth0 domain is opened; anything else returns
 * false without spawning a process. The caller always prints the URL too,
 * because a launch can succeed with no browser appearing (SSH, containers,
 * headless hosts).
 */
import { spawn } from 'child_process';
import { LOG10X_AUTH0_DOMAIN } from './auth0-device-flow.js';

export function isOpenableUrl(url: string, allowedHost: string = LOG10X_AUTH0_DOMAIN): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && parsed.host === allowedHost.toLowerCase();
}

export function tryOpenBrowser(url: string, allowedHost: string = LOG10X_AUTH0_DOMAIN): boolean {
  if (!isOpenableUrl(url, allowedHost)) return false;
  const target = new URL(url).href;
  try {
    let cmd: string;
    let args: string[];
    if (process.platform === 'darwin') {
      cmd = 'open';
      args = [target];
    } else if (process.platform === 'win32') {
      // rundll32 takes the URL as a plain argument, with no cmd.exe parsing.
      cmd = 'rundll32';
      args = ['url.dll,FileProtocolHandler', target];
    } else {
      cmd = 'xdg-open';
      args = [target];
    }

    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
