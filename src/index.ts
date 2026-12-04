// Scaffold check: confirms the toolchain runs and reports which env vars are set.
// Prints variable NAMES only, never their values.

const expected = [
  "HEDERA_TESTNET_ACCOUNT_ID",
  "HEDERA_TESTNET_PRIVATE_KEY",
  "ANTHROPIC_API_KEY",
] as const;

console.log("Hindsight scaffold OK");
for (const name of expected) {
  console.log(`${name}: ${process.env[name] ? "set" : "not set"}`);
}
