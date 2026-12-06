// ENS page: resolve each agent's ENS name live on Sepolia (ENSv2, Universal Resolver) and check every
// record against the same record recomputed in this browser from the Hedera HCS topic.
import { JsonRpcProvider, Contract, Interface, dnsEncode, namehash, AbiCoder } from "ethers";
import { readTopic, deriveRecords, textRecords, ENS_NAMES, TOPIC } from "../src/ens/record.js";

const p = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com", 11155111, { staticNetwork: true });
const iface = new Interface(["function text(bytes32 node,string key) view returns (string)"]);
const ur = new Contract("0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe", ["function resolve(bytes,bytes) view returns (bytes,address)"], p);
async function resolveText(name: string, key: string): Promise<{ value: string; resolver: string }> {
  try { const [data, resolver] = await ur.resolve(dnsEncode(name), iface.encodeFunctionData("text", [namehash(name), key])); return { value: AbiCoder.defaultAbiCoder().decode(["string"], data)[0] as string, resolver }; }
  catch { return { value: "", resolver: "" }; }
}
const $ = (id: string) => document.getElementById(id)!;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

async function render() {
  $("status").textContent = "resolving ENS names on Sepolia and reading the HCS topic…";
  const recs = deriveRecords(await readTopic());
  const cards: string[] = [];
  for (const r of recs) {
    const name = ENS_NAMES[r.agent]!;
    const want = textRecords(r);
    const keys = Object.keys(want);
    const got = await Promise.all(keys.map((k) => resolveText(name, k)));
    const resolver = got.find((g) => g.resolver)?.resolver ?? "";
    const behind = got[keys.indexOf("hindsight.last-score")]!.value !== want["hindsight.last-score"];
    let ok = 0;
    const rows = keys.map((k, i) => {
      const match = got[i]!.value === want[k];
      if (match) ok++;
      const mark = match ? `<span class="ok">✓ matches HCS</span>` : behind ? `<span class="wait">updating (new score since last ENS write)</span>` : `<span class="bad">✗ HCS says ${esc(want[k]!)}</span>`;
      return `<tr><td><code>${esc(k)}</code></td><td>${esc(got[i]!.value || "(unset)")}</td><td>${mark}</td></tr>`;
    }).join("");
    cards.push(`<section class="card"><div class="head"><div><h2>${name}</h2><div class="sub">resolved live on Sepolia via the ENS Universal Resolver → resolver <a href="https://sepolia.etherscan.io/address/${resolver}" target="_blank" rel="noopener">${resolver.slice(0, 10)}…</a> (ENSv2 PermissionedResolver)</div></div>
      <div class="big">${esc(got[keys.indexOf("hindsight.earned-limit-hbar")]!.value || "?")}<span> HBAR</span><div class="lbl">earned limit, read from ENS</div></div></div>
      <p class="verdict">${ok}/${keys.length} records match the record recomputed in your browser from Hedera HCS topic <a href="https://hashscan.io/testnet/topic/${TOPIC}" target="_blank" rel="noopener">${TOPIC}</a>.</p>
      <table><thead><tr><th>ENS text record</th><th>Value on ENS</th><th>Check against HCS</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="links"><a href="https://sepolia.app.ens.domains/${name}" target="_blank" rel="noopener">open in the ENS app ↗</a></p></section>`);
  }
  $("cards").innerHTML = cards.join("");
  $("status").textContent = `Live · read ${new Date().toLocaleTimeString(undefined, { hourCycle: "h23" })}`;
}
render().catch((e) => { $("status").textContent = `error: ${(e as Error).message}`; });
setInterval(() => render().catch(() => {}), 120_000);
