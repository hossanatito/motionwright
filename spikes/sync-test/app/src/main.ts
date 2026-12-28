// The screens: a start button, a progress bar, and the result.

import "./styles.css";

import { host } from "./host.ts";
import { type Report, describeComputer, describeResult, resultText } from "./report.ts";
import { runTest } from "./run.ts";

const find = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

function showScreen(name: "start" | "test" | "result"): void {
  for (const screen of document.querySelectorAll<HTMLElement>("[data-screen]")) screen.hidden = screen.dataset.screen !== name;
}

async function test(): Promise<Report> {
  showScreen("test");
  return runTest(host, find("#stage"), (share, doing) => {
    find<HTMLProgressElement>("#progress").value = share;
    find("#doing").textContent = `${doing}. Please leave this window alone.`;
  });
}

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const box = document.createElement("textarea");
    box.value = text;
    document.body.append(box);
    box.select();
    const copied = document.execCommand("copy");
    box.remove();
    if (!copied) throw new Error("The result could not be copied. Use Save result instead.");
  }
}

function fillList(selector: string, lines: (string | Node)[][]): void {
  find(selector).replaceChildren(
    ...lines.map((parts) => {
      const item = document.createElement("li");
      item.append(...parts);
      return item;
    }),
  );
}

const strong = (text: string) => Object.assign(document.createElement("strong"), { textContent: text });

function showResult(report: Report): void {
  const { title, lead, reasons, measurements } = describeResult(report);
  find("#verdict").textContent = title;
  find("#verdict").dataset.verdict = report.verdict;
  find("#lead").replaceChildren(...lead.map((line) => Object.assign(document.createElement("p"), { textContent: line })));
  find("#why").hidden = reasons.length === 0;
  fillList("#reasons", reasons.map(({ reason, advice }) => [strong(reason), ` ${advice}`]));
  fillList("#measurements", measurements.map((line) => [line]));
  find("#computer").textContent = describeComputer(report);
  const say = (text: string) => (find("#said").textContent = text);
  const failed = (error: unknown) => say(error instanceof Error ? error.message : String(error));
  find("#copy").onclick = () => copy(resultText(report)).then(() => say("Copied."), failed);
  find("#save").onclick = () => host.saveReport(JSON.stringify(report, null, 2)).then((path) => say(`Saved to ${path}`), failed);
  showScreen("result");
}

/** Warns about sound that is off. The test itself could not tell: it hears only what it sends to Windows. */
async function warnOfSilence(): Promise<void> {
  const { soundMuted } = await host.machineInfo();
  find("#muted").hidden = soundMuted !== true;
}

find("#start").onclick = async () => showResult(await test());
find("#again").onclick = async () => showResult(await test());

if (host.auto) {
  try {
    await host.saveReport(JSON.stringify(await test(), null, 2));
    await host.finish(0);
  } catch {
    await host.finish(1);
  }
} else {
  showScreen("start");
  const look = () => void warnOfSilence().catch(() => {});
  look();
  // The person may have gone to turn the sound on.
  window.addEventListener("focus", look);
}
