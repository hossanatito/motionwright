import { execFile } from "node:child_process";
import { promisify } from "node:util";

interface Program {
  pid: number;
  parent: number;
  name: string;
}

/**
 * The programs this process started, and those they started in turn, that are still running.
 * `except` names one to leave out along with everything it started.
 */
export async function childPrograms(except?: number): Promise<string[]> {
  const { programs, lister } = await listPrograms();
  return startedBy(process.pid, programs, [except, lister]).map(
    ({ pid, name }) => `${name} (${pid})`,
  );
}

/** The programs in a list that `root` started, directly or not, without `leaveOut` and theirs. */
export function startedBy(
  root: number,
  programs: Program[],
  leaveOut: (number | undefined)[],
): Program[] {
  // Windows gives the number of a program that has ended to a new one, and does not correct its
  // children, so a program can seem to be its own ancestor.
  const visited = new Set([root, ...leaveOut]);
  const found: Program[] = [];
  const visit = (parent: number) => {
    for (const program of programs) {
      if (program.parent !== parent || visited.has(program.pid)) continue;
      visited.add(program.pid);
      found.push(program);
      visit(program.pid);
    }
  };
  visit(root);
  return found;
}

async function listPrograms(): Promise<{ programs: Program[]; lister: number | undefined }> {
  const run = promisify(execFile);
  const windows = process.platform === "win32";
  const listing = windows
    ? run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL], OPTIONS)
    : run("ps", ["-A", "-o", "pid=,ppid=,stat=,comm="], OPTIONS);
  const { stdout } = await listing;
  return {
    programs: windows ? readPowerShell(stdout) : readPs(stdout),
    lister: listing.child.pid,
  };
}

const OPTIONS = { maxBuffer: 16 * 1024 * 1024, windowsHide: true };

const POWERSHELL =
  "Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name | " +
  "ConvertTo-Json -Compress";

function readPowerShell(text: string): Program[] {
  const list: { ProcessId: number; ParentProcessId: number; Name: string }[] = JSON.parse(text);
  return (
    list
      .map(({ ProcessId: pid, ParentProcessId: parent, Name: name }) => ({ pid, parent, name }))
      // The idle process is number 0 and its own parent.
      .filter(({ pid, parent }) => pid !== parent)
  );
}

function readPs(text: string): Program[] {
  return text.split("\n").flatMap((line) => {
    const [, pid, parent, state, name] = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/) ?? [];
    // A program that has ended but is still listed has state Z.
    if (!name || state?.startsWith("Z")) return [];
    return [{ pid: Number(pid), parent: Number(parent), name }];
  });
}
