// ENS page: resolve agents' ENS names live on Sepolia (ENSv2, Universal Resolver) and check every
// record against the same record recomputed in this browser from the Hedera HCS topic.
import { JsonRpcProvider, Contract, Interface, dnsEncode, namehash, AbiCoder } from "ethers";
import { readTopic, deriveRecords, textRecords, ENS_NAMES, type AgentRecord } from "../src/ens/record.js";

const p = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com", 11155111, { staticNetwork: true });
const iface = new Interface(["function text(bytes32 node,string key) view returns (string)"]);
const ur = new Contract("0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe", ["function resolve(bytes,bytes) view returns (bytes,address)"], p);
async function resolveText(name: string, key: string): Promise<{ value: string; resolver: string }> {
  try {
    const [data, resolver] = await ur.resolve(dnsEncode(name), iface.encodeFunctionData("text", [namehash(name), key]));
    return { value: AbiCoder.defaultAbiCoder().decode(["string"], data)[0] as string, resolver };
  } catch { return { value: "", resolver: "" }; }
}
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const KEYS = ["hindsight.earned-limit-hbar", "hindsight.tiers", "hindsight.windows-graded", "hindsight.inside-range", "hindsight.verdicts", "hindsight.swaps-executed", "hindsight.model", "hindsight.prompt-version", "hindsight.hcs-topic", "hindsight.last-score", "description", "url", "com.github"];
const SHOWN = 6; // records visible before "show all"
const MODEL: Record<string, string> = { "claude-opus-5-5": "Claude Opus 5.5", "claude-sonnet-5-5": "Claude Sonnet 5.5" };
const open = new Set<string>();
let records: AgentRecord[] = [];

/** One ENS "ID card". `want` (from Hedera) is null for names that aren't Hindsight agents we know of. */
async function card(name: string, want: Record<string, string> | null): Promise<string> {
  const got = await Promise.all(KEYS.map((k) => resolveText(name, k)));
  const ens = Object.fromEntries(KEYS.map((k, i) => [k, got[i]!.value]));
  const resolver = got.find((g) => g.resolver)?.resolver ?? "";
  if (!ens["hindsight.earned-limit-hbar"]) return `<div class="empty"><b style="font-family:var(--mono)">${esc(name)}</b> has no Hindsight record${resolver ? "" : " (or doesn't resolve on Sepolia)"}.</div>`;
  const keys = KEYS.filter((k) => ens[k]);
  const behind = !!want && ens["hindsight.last-score"] !== want["hindsight.last-score"];
  const okN = want ? keys.filter((k) => ens[k] === want[k]).length : 0;
  const badge = !want ? `<span class="badge b-wait">not a known Hindsight agent</span>`
    : okN === keys.length ? `<span class="badge b-ok">✅ verified on Hedera</span>`
    : behind ? `<span class="badge b-wait">⏳ syncing</span>` : `<span class="badge b-bad">✗ ${keys.length - okN} differ</span>`;
  const mark = (k: string) => !want ? "" : ens[k] === want[k] ? `<span class="m">✓</span>` : behind ? `<span class="m w">⟳</span>` : `<span class="m x">✗</span>`;
  const line = (k: string) => `<div class="rec"><span class="k">${esc(k)}</span><span class="v" title="${esc(ens[k]!)}">${esc(ens[k]!)}</span>${mark(k)}</div>`;
  const t = Object.fromEntries((ens["hindsight.tiers"] || "").split(";").map((x) => x.split(/<=|>/) as [string, string]));
  const cls = name.includes("sonnet") ? "sonnet" : "";
  return `<div class="id ${cls}"><div class="inner">
    <div class="idtop"><span>🪪 Agent identity</span><span class="net"><span>ENSv2</span><span>Sepolia</span></span></div>
    <div class="ens">${esc(name)}</div>
    <div class="model">${esc(MODEL[ens["hindsight.model"]!] ?? ens["hindsight.model"] ?? "")} · resolver <a href="https://sepolia.etherscan.io/address/${resolver}" target="_blank" rel="noopener">${resolver.slice(0, 6)}…${resolver.slice(-4)}</a></div>
    <div class="row"><div><div class="lim">${esc(ens["hindsight.earned-limit-hbar"]!)}<span>HBAR</span></div><div class="limlbl">🤖 trusted to act alone, resolved from ENS</div></div>${badge}</div>
    <div class="tiers"><div class="tier t1"><small>🟢 Alone</small><b>≤ ${esc(t.alone ?? "?")}</b></div><div class="tier t2"><small>✋ Co-sign</small><b>≤ ${esc(t.cosign ?? "?")}</b></div><div class="tier t3"><small>⛔ Refused</small><b>&gt; ${esc(t.refused ?? "?")}</b></div></div>
    <div class="recs">${keys.slice(0, SHOWN).map(line).join("")}</div>
    <details data-k="${esc(name)}"${open.has(name) ? " open" : ""}><summary>+ ${keys.length - SHOWN} more text records</summary><div class="recs">${keys.slice(SHOWN).map(line).join("")}</div></details>
    <div class="links"><a href="https://sepolia.app.ens.domains/${esc(name)}" target="_blank" rel="noopener">Open in the ENS app ↗</a> &nbsp;·&nbsp; <a href="./">Full record on the timeline</a></div>
  </div></div>`;
}
const wantFor = (name: string) => { const r = records.find((x) => ENS_NAMES[x.agent] === name); return r ? textRecords(r) : null; };
function wire() {
  document.querySelectorAll("details[data-k]").forEach((d) => d.addEventListener("toggle", () => { const k = (d as HTMLElement).dataset.k!; (d as HTMLDetailsElement).open ? open.add(k) : open.delete(k); }));
}
async function render() {
  records = deriveRecords(await readTopic());
  const html = await Promise.all(Object.values(ENS_NAMES).map((n) => card(n, wantFor(n))));
  $("cards").innerHTML = html.join("");
  wire();
  $("status").textContent = `live · ${new Date().toLocaleTimeString(undefined, { hourCycle: "h23" })}`;
}
async function lookup(name: string) {
  name = name.trim().toLowerCase();
  if (!name) return;
  if (!name.endsWith(".eth")) name += ".eth";
  ($("q") as HTMLInputElement).value = name;
  $("lookup").innerHTML = `<div class="empty">Resolving <b style="font-family:var(--mono)">${esc(name)}</b> on Sepolia…</div>`;
  if (!records.length) records = deriveRecords(await readTopic());
  $("lookup").innerHTML = await card(name, wantFor(name));
  wire();
}
$("f").addEventListener("submit", (e) => { e.preventDefault(); lookup(($("q") as HTMLInputElement).value).catch((err) => { $("lookup").innerHTML = `<div class="empty">error: ${esc((err as Error).message)}</div>`; }); });
document.querySelectorAll(".quick button").forEach((b) => b.addEventListener("click", () => lookup((b as HTMLElement).dataset.n!)));
$("status").textContent = "resolving on Sepolia…";
render().catch((e) => { $("status").textContent = `error: ${(e as Error).message}`; });
setInterval(() => render().catch(() => {}), 120_000);
