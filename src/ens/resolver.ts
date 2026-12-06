// Deploy one ENSv2 PermissionedResolver (via the VerifiableFactory) owned by the project key,
// point both agent names at it, write a text record, and resolve through the Universal Resolver.
import { PrivateKey } from "@hashgraph/sdk";
import { JsonRpcProvider, Wallet, Contract, Interface, hexlify, randomBytes, id, namehash, dnsEncode, AbiCoder } from "ethers";
const p = new JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com", 11155111, { staticNetwork: true });
const w = new Wallet("0x" + Buffer.from(PrivateKey.fromStringDer(process.env.HEDERA_TESTNET_PRIVATE_KEY!).toBytesRaw()).toString("hex"), p);
let checks = 0; const check = (c: boolean, m: string) => { if (!c) throw new Error("CHECK FAILED: " + m); checks++; };
const FACTORY = "0xda70306c98e97ece36f997a21368e53298572991", IMPL = "0x115eb53f0c60696633855f90b138178fb40b2b2c", ETHREG = "0xd4ebcbbdf463c9c45784603db0ddd499bc44a8b4";
const ROLE_SET_TEXT = 1n << 4n, ROLE_SET_TEXT_ADMIN = ROLE_SET_TEXT << 128n;
const resIface = new Interface(["function initialize((address account,uint256 roleBitmap)[] grants, bytes[] calls)", "function setText(bytes name,string key,string value)", "function text(bytes32 node,string key) view returns (string)"]);
const factory = new Contract(FACTORY, ["function deployProxy(address implementation,uint256 salt,bytes data) returns (address)", "event ProxyDeployed(address indexed sender,address indexed proxyAddress,uint256 salt,address implementation)"], w);
const init = resIface.encodeFunctionData("initialize", [[{ account: w.address, roleBitmap: ROLE_SET_TEXT | ROLE_SET_TEXT_ADMIN }], []]);
const rc = await (await factory.deployProxy(IMPL, BigInt(hexlify(randomBytes(16))), init)).wait();
const ev = rc!.logs.map((l: any) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e: any) => e?.name === "ProxyDeployed");
check(!!ev, "proxy deployed"); const RES = ev!.args.proxyAddress as string; console.log("PermissionedResolver", RES, "tx", rc!.hash);
const ethreg = new Contract(ETHREG, ["function setResolver(uint256 anyId,address resolver)", "function getResolver(string label) view returns (address)"], w);
const res = new Contract(RES, resIface, w);
const ur = new Contract("0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe", ["function resolve(bytes,bytes) view returns (bytes,address)"], p);
for (const l of ["hindsight-opus", "hindsight-sonnet"]) {
  const n = `${l}.eth`;
  const r1 = await (await ethreg.setResolver(BigInt(id(l)), RES)).wait(); console.log("setResolver", n, r1!.hash);
  const r2 = await (await res.setText(dnsEncode(n), "description", `Hindsight agent (${l.split("-")[1]}): live earned limit and graded record, mirrored from Hedera HCS topic 0.0.11727997`)).wait(); console.log("setText", n, r2!.hash);
  await new Promise((r) => setTimeout(r, 4000));
  const [data, via] = await ur.resolve(dnsEncode(n), resIface.encodeFunctionData("text", [namehash(n), "description"]));
  const v = AbiCoder.defaultAbiCoder().decode(["string"], data)[0] as string; console.log("RESOLVED", n, "via", via, "->", v.slice(0, 50));
  check(v.startsWith("Hindsight agent"), `${n} resolves through the Universal Resolver`);
}
console.log("RESOLVER", RES, "checks passed:", checks);
