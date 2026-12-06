// ENS publisher: recompute each agent's record from the HCS topic and write it into the agent's ENS name
// (Sepolia, ENSv2 PermissionedResolver). Writes only keys whose value changed. --watch repeats every 5 min.
import { PrivateKey } from "@hashgraph/sdk";
import { JsonRpcProvider, Wallet, Contract, Interface, dnsEncode, namehash, AbiCoder } from "ethers";
import { readTopic, deriveRecords, textRecords, ENS_NAMES } from "./record.js";

export const ENS_RESOLVER = "0x2270b5fd68016455E26A693e48BC98107AEbD10f";
const p = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com", 11155111, { staticNetwork: true });
const w = new Wallet("0x" + Buffer.from(PrivateKey.fromStringDer(process.env.HEDERA_TESTNET_PRIVATE_KEY!).toBytesRaw()).toString("hex"), p);
const iface = new Interface(["function setText(bytes name,string key,string value)", "function text(bytes32 node,string key) view returns (string)", "function multicall(bytes[] data) returns (bytes[])"]);
const res = new Contract(ENS_RESOLVER, iface, w);
const ur = new Contract("0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe", ["function resolve(bytes,bytes) view returns (bytes,address)"], p);
/** Read a text record the way any ENS client does: through the Universal Resolver. "" if unset. */
async function readText(name: string, key: string): Promise<string> {
  try { const [data] = await ur.resolve(dnsEncode(name), iface.encodeFunctionData("text", [namehash(name), key])); return AbiCoder.defaultAbiCoder().decode(["string"], data)[0] as string; }
  catch { return ""; }
}
const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);

async function once() {
  const recs = deriveRecords(await readTopic());
  if (recs.length !== 2) throw new Error(`expected 2 agents, got ${recs.length}`);
  for (const r of recs) {
    const name = ENS_NAMES[r.agent]!;
    const want = textRecords(r);
    const calls: string[] = [];
    for (const [k, v] of Object.entries(want)) if ((await readText(name, k)) !== v) calls.push(iface.encodeFunctionData("setText", [dnsEncode(name), k, v]));
    if (!calls.length) { log(`${name}: up to date (limit ${want["hindsight.earned-limit-hbar"]})`); continue; }
    const rc = await (await res.multicall(calls)).wait();
    for (const [k, v] of Object.entries(want)) if ((await readText(name, k)) !== v) throw new Error(`${name} ${k} not written`);
    log(`${name}: wrote ${calls.length} records (limit ${want["hindsight.earned-limit-hbar"]}, ${r.windowsGraded} graded) tx ${rc!.hash}`);
  }
}

if (process.argv.includes("--watch")) {
  for (;;) { try { await once(); } catch (e) { log(`ERROR ${(e as Error).message}`); } await new Promise((r) => setTimeout(r, 5 * 60_000)); }
} else await once();
