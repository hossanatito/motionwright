// The screens: a start button, a progress bar, and the result.

import "./styles.css";

import { CAUSE_HEADINGS, CAUSE_TABLE_NOTE, type CauseReport, causeLines, causeRows, causeText, conclude } from "./cause.ts";
import { findCause, serveTasks } from "./find-cause.ts";
import { type CauseSize, host } from "./host.ts";
import { type Report, describeComputer, describeResult, resultText } from "./report.ts";
import { runTest } from "./run.ts";

const find = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

function showScreen(name: "start" | "test" | "result"): void {
  for (const screen of document.querySelectorAll<HTMLElement>("[data-screen]")) screen.hidden = screen.dataset.screen !== name;
}

function showProgress(share: number, doing: string): void {
  find<HTMLProgressElement>("#progress").value = share;
  find("#doing").textContent = `${doing}. Please leave this window alone.`;
}

async function test(): Promise<Report> {
  showScreen("test");
  return runTest(host, find("#stage"), showProgress);
}

/** All of "Find the cause", as the button runs it. */
const WHOLE_CAUSE: CauseSize = { rounds: 5, seconds: 60 };

async function cause(size: CauseSize) {
  showScreen("test");
  return findCause(host, find("#stage"), size, showProgress);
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
  find("#table").hidden = true;
  find("#why").hidden = reasons.length === 0;
  fillList("#reasons", reasons.map(({ reason, advice }) => [strong(reason), ` ${advice}`]));
  fillList("#measurements", measurements.map((line) => [line]));
  find("#computer").textContent = describeComputer(report);
  say("");
  find("#copy").onclick = () => copy(resultText(report)).then(() => say("Copied."), failed);
  find("#save").onclick = () => host.saveReport(JSON.stringify(report, null, 2)).then((path) => say(`Saved to ${path}`), failed);
  find("#again").onclick = async () => showResult(await test());
  showScreen("result");
}

const say = (text: string) => (find("#said").textContent = text);
const failed = (error: unknown) => say(error instanceof Error ? error.message : String(error));

function showCause({ report, savedTo }: { report: CauseReport; savedTo: string | null }): void {
  find("#verdict").textContent = report.stopped ? "It ended early" : "Finished";
  find("#verdict").dataset.verdict = "cause";
  const row = (cells: string[], tag: "th" | "td") => {
    const line = document.createElement("tr");
    line.append(...cells.map((text) => Object.assign(document.createElement(tag), { textContent: text })));
    return line;
  };
  find("#table").replaceChildren(row(CAUSE_HEADINGS, "th"), ...causeRows(report).map((cells) => row(cells, "td")));
  find("#table").hidden = false;
  find("#lead").replaceChildren(...[CAUSE_TABLE_NOTE, ...conclude(report)].map((line) => Object.assign(document.createElement("p"), { textContent: line })));
  find("#why").hidden = true;
  fillList("#measurements", causeLines(report).map((line) => [line]));
  find("#computer").textContent = "";
  const saved = savedTo ? `Saved to ${savedTo}` : "";
  say(saved);
  find("#copy").onclick = () => copy(causeText(report)).then(() => say("Copied."), failed);
  find("#save").onclick = () => host.saveCause(report.startedAt, causeText(report)).then((path) => say(`Saved to ${path}`), failed);
  find("#again").onclick = async () => showCause(await cause(WHOLE_CAUSE));
  showScreen("result");
}

/** Warns about sound that is off. The test itself could not tell: it hears only what it sends to Windows. */
async function warnOfSilence(): Promise<void> {
  const { soundMuted } = await host.machineInfo();
  find("#muted").hidden = soundMuted !== true;
}

find("#start").onclick = async () => showResult(await test());
find("#find").onclick = async () => showCause(await cause(WHOLE_CAUSE));

if (host.role === "software") {
  showScreen("test");
  await serveTasks(host, find("#stage"), showProgress);
} else if (host.auto) {
  try {
    const report = host.autoCause ? (await cause(host.autoCause)).report : await test();
    await host.saveReport(JSON.stringify(report, null, 2));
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
