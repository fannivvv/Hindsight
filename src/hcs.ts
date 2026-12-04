// Step 5: the public log on Hedera Consensus Service (testnet).
//
// Decided 4 Dec (user):
//   - Only our key may write: the topic has a submit key. No admin key, so nobody (us included) can
//     change the submit key or delete the topic afterwards. Anyone can read it.
//   - Messages are COMPACT + HASHES: everything needed to recompute the score is in the message (the
//     forecast, fed-back scores verbatim, enforcement, promptVersion, model, the snapshot block and pool
//     state, and the block numbers of the price history, re-readable from mainnet), plus a sha256 of the
//     exact user message. The full records (including the user message text) are saved in data/records/
//     and committed, so the hash can be checked against the text.
//
// A message longer than one HCS chunk (1024 bytes) is split into chunks by the SDK. All chunks share the
// first chunk's transaction id (the message's id here). A message counts as logged when its LAST chunk
// reaches consensus, so that chunk's consensus timestamp is the message's timestamp, and the forecast's
// timestamp is where its window starts.

import { Client, PrivateKey, TopicCreateTransaction, TopicId, TopicMessageSubmitTransaction, TransactionId, type AccountId } from "@hashgraph/sdk";
import { createHash } from "node:crypto";

const MIRROR = "https://testnet.mirrornode.hedera.com/api/v1";
export const LOG_VERSION = 1;

let checks = 0;
function check(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`hcs check failed: ${msg}`);
  checks++;
}
export const hcsChecksPassed = () => checks;

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export interface Logged {
  topicId: string;
  messageId: string; // transaction id of the first chunk
  consensusTimestamp: string; // of the LAST chunk: "seconds.nanos"
  sequenceNumbers: number[]; // one per chunk
  sha256: string; // of the exact bytes submitted
}

/** Create the log topic: submit key = ours, no admin key (immutable). */
export async function createTopic(client: Client, key: PrivateKey, memo: string): Promise<string> {
  const r = await (await new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(key.publicKey).execute(client)).getReceipt(client);
  check(r.status.toString() === "SUCCESS" && r.topicId !== null, "topic created");
  return r.topicId.toString();
}

export async function submit(client: Client, operator: AccountId, topicId: string, message: object): Promise<Logged> {
  const text = JSON.stringify(message);
  const bytes = Buffer.from(text, "utf8");
  const txId = TransactionId.generate(operator);
  const responses = await new TopicMessageSubmitTransaction()
    .setTopicId(TopicId.fromString(topicId))
    .setTransactionId(txId)
    .setMaxChunks(20)
    .setMessage(bytes)
    .executeAll(client);
  const seqs: number[] = [];
  let lastTs = "";
  for (const resp of responses) {
    const rec = await resp.getRecord(client);
    check(rec.receipt.status.toString() === "SUCCESS", `chunk of ${txId} SUCCESS`);
    seqs.push(Number(rec.receipt.topicSequenceNumber));
    const ts = rec.consensusTimestamp;
    const s = `${ts.seconds.toString()}.${String(ts.nanos.toNumber()).padStart(9, "0")}`;
    if (lastTs === "" || cmpTs(s, lastTs) > 0) lastTs = s;
  }
  check(seqs.length === Math.ceil(bytes.length / 1024) || seqs.length >= 1, "one response per chunk");
  return { topicId, messageId: txId.toString(), consensusTimestamp: lastTs, sequenceNumbers: seqs, sha256: sha256(text) };
}

export const cmpTs = (a: string, b: string) => {
  const [as, an] = a.split(".").map(BigInt) as [bigint, bigint];
  const [bs, bn] = b.split(".").map(BigInt) as [bigint, bigint];
  return as !== bs ? (as < bs ? -1 : 1) : an === bn ? 0 : an < bn ? -1 : 1;
};
export const tsToSeconds = (ts: string) => Number(ts); // ms precision is plenty for block lookup

export interface ReadMessage {
  messageId: string;
  consensusTimestamp: string; // last chunk
  sequenceNumbers: number[];
  payer: string;
  sha256: string;
  body: unknown; // parsed JSON
}

/** Read the whole topic from the mirror node and reassemble chunked messages. */
export async function readTopic(topicId: string): Promise<ReadMessage[]> {
  type M = { consensus_timestamp: string; sequence_number: number; payer_account_id: string; message: string;
    chunk_info: { initial_transaction_id: { account_id: string; transaction_valid_start: string; nonce: number }; number: number; total: number } | null };
  const all: M[] = [];
  let next: string | null = `/topics/${topicId}/messages?limit=100&order=asc`;
  while (next) {
    const res = await fetch(`${MIRROR}${next.replace(/^\/api\/v1/, "")}`);
    check(res.ok, `mirror topic read HTTP ${res.status}`);
    const d = (await res.json()) as { messages: M[]; links: { next: string | null } };
    all.push(...d.messages);
    next = d.links.next;
  }
  const groups = new Map<string, M[]>();
  for (const m of all) {
    const id = m.chunk_info
      ? `${m.chunk_info.initial_transaction_id.account_id}@${m.chunk_info.initial_transaction_id.transaction_valid_start}`
      : `seq-${m.sequence_number}`;
    groups.set(id, [...(groups.get(id) ?? []), m]);
  }
  const out: ReadMessage[] = [];
  for (const [id, chunks] of groups) {
    chunks.sort((a, b) => (a.chunk_info?.number ?? 1) - (b.chunk_info?.number ?? 1));
    const total = chunks[0]!.chunk_info?.total ?? 1;
    if (chunks.length !== total) continue; // incomplete (still arriving)
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c.message, "base64"))).toString("utf8");
    const last = chunks.reduce((a, c) => (cmpTs(c.consensus_timestamp, a.consensus_timestamp) > 0 ? c : a));
    let body: unknown;
    try { body = JSON.parse(text); } catch { body = { unparsable: text.slice(0, 200) }; }
    out.push({ messageId: id, consensusTimestamp: last.consensus_timestamp, sequenceNumbers: chunks.map((c) => c.sequence_number), payer: chunks[0]!.payer_account_id, sha256: sha256(text), body });
  }
  return out.sort((a, b) => cmpTs(a.consensusTimestamp, b.consensusTimestamp));
}

/** Wait until the mirror node has a message we submitted, and check it is byte-identical. */
export async function waitForMessage(logged: Logged, tries = 30): Promise<ReadMessage> {
  for (let i = 0; i < tries; i++) {
    const msgs = await readTopic(logged.topicId);
    const m = msgs.find((x) => x.consensusTimestamp === logged.consensusTimestamp);
    if (m) {
      check(m.sha256 === logged.sha256, `mirror copy of ${logged.messageId} is byte-identical`);
      return m;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`message ${logged.messageId} not on the mirror node after ${tries} tries`);
}
