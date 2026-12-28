// The screens: a start button, a progress bar, and the result.

import "./styles.css";

import { host } from "./host.ts";
import { type Report, describeResult } from "./report.ts";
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

function showResult(report: Report): void {
  const { title, lines } = describeResult(report);
  const { machine, refreshHz } = report;
  const json = JSON.stringify(report, null, 2);
  const computer = [machine.cpu, machine.gpu, `${machine.memoryGb} GB of memory`, `${refreshHz} Hz screen`, machine.os, `WebView ${machine.webview}`];
  find("#verdict").textContent = title;
  find("#verdict").dataset.verdict = report.verdict;
  find("#details").replaceChildren(
    ...lines.map((line) => {
      const item = document.createElement("li");
      item.textContent = line;
      return item;
    }),
  );
  find("#computer").textContent = computer.join(" · ");
  const say = (text: string) => (find("#said").textContent = text);
  const failed = (error: unknown) => say(error instanceof Error ? error.message : String(error));
  find("#copy").onclick = () => copy(json).then(() => say("Copied."), failed);
  find("#save").onclick = () => host.saveReport(json).then((path) => say(`Saved to ${path}`), failed);
  showScreen("result");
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
}
