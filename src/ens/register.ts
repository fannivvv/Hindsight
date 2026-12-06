// One-off: register hindsight-opus.eth and hindsight-sonnet.eth on Sepolia ENSv2, owned by the project key.
// Sepolia testnet only (no real money): mints free MockUSDC (ENS's public test token), pays 8 MockUSDC per name for 1 year.
import { PrivateKey } from "@hashgraph/sdk";
import { JsonRpcProvider, Wallet, Contract, hexlify, randomBytes, ZeroAddress, ZeroHash, namehash } from "ethers";
const p = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com", 11155111, { staticNetwork: true });
const k = PrivateKey.fromStringDer(process.env.HEDERA_TESTNET_PRIVATE_KEY!);
const w = new Wallet("0x" + Buffer.from(k.toBytesRaw()).toString("hex"), p);
const REG = "0xf633e7fc17e2bbe0d0965d18ec1821dcb754a3d3"; // ENSv2 ETHRegistrar (Sepolia)
const RES = "0xdc4a563d00f5c3012b699794eb9e13a561be386f"; // PublicResolverV2 (Sepolia)
const USDC = "0x240b0316df57887dbbe58b586508b19e633a14aa"; // ENS MockUSDC, accepted by the live price oracle
const reg = new Contract(REG, ["function makeCommitment(string,address,bytes32,address,address,uint64,bytes32) pure returns (bytes32)", "function commit(bytes32)", "function register(string,address,bytes32,address,address,uint64,address,bytes32) returns (uint256)", "function isAvailable(string) view returns (bool)"], w);
const usdc = new Contract(USDC, ["function mint(address,uint256)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], w);
const res = new Contract(RES, ["function setText(bytes32,string,string)", "function text(bytes32,string) view returns (string)"], w);
let checks = 0;
const check = (c: boolean, m: string) => { if (!c) throw new Error("CHECK FAILED: " + m); checks++; };

check(w.address.toLowerCase() === "0x8af6e4006729d9464cb15c56f4c344b3d8b4f6cb", "wallet is the project address");
const DUR = 31536000n;
const labels = ["hindsight-opus", "hindsight-sonnet"];
await (await usdc.mint(w.address, 50_000_000n)).wait();
await (await usdc.approve(REG, 50_000_000n)).wait();
check((await usdc.balanceOf(w.address)) >= 16_000_100n, "minted enough MockUSDC");
const secrets: Record<string, string> = {};
for (const l of labels) {
  check(await reg.isAvailable(l), `${l} available`);
  secrets[l] = hexlify(randomBytes(32));
  const c = await reg.makeCommitment(l, w.address, secrets[l], ZeroAddress, RES, DUR, ZeroHash);
  await (await reg.commit(c)).wait();
  console.log("committed", l);
}
console.log("waiting 75s for the commitment age...");
await new Promise((r) => setTimeout(r, 75_000));
for (const l of labels) {
  const rc = await (await reg.register(l, w.address, secrets[l], ZeroAddress, RES, DUR, USDC, ZeroHash)).wait();
  console.log("registered", l, rc!.hash);
  check(!(await reg.isAvailable(l)), `${l} now taken`);
}
for (const l of labels) {
  const node = namehash(`${l}.eth`);
  const rc = await (await res.setText(node, "description", `Hindsight agent (${l.split("-")[1]}): live earned limit and graded record, mirrored from Hedera HCS topic 0.0.11727997`)).wait();
  console.log("setText", l, rc!.hash);
  check((await res.text(node, "description")).startsWith("Hindsight agent"), `${l} text readable`);
}
console.log("checks passed:", checks);
