import { execFile, execFileSync, spawn } from 'node:child_process';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

export interface UninstallResult {
  ok: boolean;
  message: string;
}

const dataDir = () => process.env.CREWAI_HOME ?? join(homedir(), '.crewai');

function globalNpmPackage(): string | null {
  if (basename(process.execPath).toLowerCase() !== 'node.exe' && basename(process.execPath).toLowerCase() !== 'node') return null;
  try {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const root = execFileSync(npm, ['root', '--global'], {
      encoding: 'utf8', windowsHide: true, ...(process.platform === 'win32' ? { shell: true } : {}),
    }).trim();
    const packageDir = resolve(dirname(process.argv[1] ?? ''), '..');
    const globalDir = resolve(root, 'crewai');
    const rel = packageDir.slice(globalDir.length);
    return (packageDir === globalDir || (packageDir.startsWith(`${globalDir}${sep}`) && rel.length > 0)) ? globalDir : null;
  } catch {
    return null;
  }
}

function scheduleWindowsDelete(file: string): Promise<void> {
  const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
  const scriptPath = `${file}.${process.pid}.uninstall.ps1`;
  const script = `$ownerPid=${process.pid}\n$target=${quote(file)}\nwhile (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 250 }\nfor ($i=0; $i -lt 40 -and (Test-Path -LiteralPath $target); $i++) { try { Remove-Item -LiteralPath $target -Force -ErrorAction Stop } catch { Start-Sleep -Milliseconds 250 } }\nRemove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue\n`;
  writeFileSync(scriptPath, script, 'utf8');
  return new Promise((resolvePromise, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath], {
      detached: true, windowsHide: true, stdio: 'ignore',
    });
    child.unref();
    child.once('spawn', () => resolvePromise());
    child.once('error', (error) => {
      try { rmSync(scriptPath, { force: true }); } catch { /* best effort */ }
      reject(error);
    });
  });
}

/** Uninstall the program and its extracted runtime while preserving the user's identity and chat data. */
export async function uninstall(options: { execPath?: string; platform?: string; home?: string } = {}): Promise<UninstallResult> {
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? dataDir();
  const packageDir = globalNpmPackage();

  if (packageDir) {
    const npm = platform === 'win32' ? 'npm.cmd' : 'npm';
    return new Promise((resolvePromise) => {
      execFile(npm, ['uninstall', '--global', 'crewai'], {
        windowsHide: true, ...(platform === 'win32' ? { shell: true } : {}),
      }, (error, _stdout, stderr) => {
        if (error) {
          resolvePromise({ ok: false, message: `Could not uninstall the global npm package: ${String(stderr || error.message).trim()}` });
          return;
        }
        try { rmSync(join(home, 'bin'), { recursive: true, force: true }); } catch { /* best effort */ }
        resolvePromise({ ok: true, message: 'Global crewai package removed. Your identity, settings and chat history are still in ' + home + '.' });
      });
    });
  }

  const executableName = basename(execPath);
  if (!/^crewai(?:-.*)?(?:\.exe)?$/i.test(executableName)) {
    return {
      ok: false,
      message: 'This crewai command is running from source. Remove it with `npm uninstall --global crewai` (global install) or `npm uninstall crewai` (local install).',
    };
  }

  try {
    rmSync(join(home, 'bin'), { recursive: true, force: true });
    if (platform === 'win32') {
      const pending = `${execPath}.uninstall`;
      renameSync(execPath, pending);
      try {
        await scheduleWindowsDelete(pending);
      } catch (error) {
        try { renameSync(pending, execPath); } catch { /* keep the pending file if restoration is unavailable */ }
        throw error;
      }
    }
    else rmSync(execPath, { force: true });
    return {
      ok: true,
      message: `crewai has been uninstalled. Your identity, settings and chat history are still in ${home}.`,
    };
  } catch (error) {
    return { ok: false, message: `Could not remove crewai: ${error instanceof Error ? error.message : String(error)}` };
  }
}
