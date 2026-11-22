// Client code samples for the homepage showcase.
// Each sample has a body per client. The connection block is inserted at
// `{connect}`, so the same body runs against one node or a cluster.

export const connections = {
  single: {
    dotnet: `var client = new KahunaClient("https://localhost:8082");`,
    typescript: `await using client = new KahunaClient({
  endpoints: ["https://localhost:8082"],
  allowInsecureCertificateValidation: true // local dev certificate
});`,
  },
  cluster: {
    dotnet: `var client = new KahunaClient([
    "https://kahuna-1.internal:8082",
    "https://kahuna-2.internal:8082",
    "https://kahuna-3.internal:8082"
]);`,
    typescript: `await using client = new KahunaClient({
  endpoints: [
    "https://kahuna-1.internal:8082",
    "https://kahuna-2.internal:8082",
    "https://kahuna-3.internal:8082"
  ]
});`,
  },
};

export const topologies = {
  single: {
    label: 'Single node',
    badge: '1 node',
    title: 'One node for development and tests',
    points: [
      'Start one container and connect to one endpoint.',
      'Persistent data goes to disk, but there are no replicas: if the node stops, the data is unavailable until it restarts.',
      'Use it for local development, CI, and workloads that can accept downtime.',
    ],
    command: 'docker run --rm -p 8082:8082 -v kahuna-data:/data kahunakv/kahuna:latest',
    links: [
      {to: '/docs/server-installation/#docker', label: 'Install a server'},
    ],
  },
  cluster: {
    label: 'Cluster',
    badge: '3 nodes',
    title: 'A replicated cluster for production',
    points: [
      'Each partition keeps replicas on several nodes and commits persistent writes through a Raft quorum.',
      'With three replicas, a partition keeps working after one replica fails and a new leader is elected.',
      'The client learns which node leads each partition and sends key/value, lock, and sequence operations straight to it.',
    ],
    links: [
      {to: '/docs/server-installation/#local-three-node-cluster', label: 'Run a local cluster'},
      {to: '/docs/kubernetes-operator/', label: 'Deploy on Kubernetes'},
    ],
  },
};

export const samples = [
  {
    id: 'locks',
    icon: 'shield',
    title: 'Distributed locks',
    hint: 'One worker per job',
    file: {dotnet: 'InvoiceWorker.cs', typescript: 'invoice-worker.ts'},
    docs: '/docs/distributed-locks/',
    docsLabel: 'Read the locks guide',
    points: [
      'Only one worker processes the invoice. Others wait up to 5 seconds, then give up.',
      'The lease expires after 30 seconds if the owner crashes, so the job never stays stuck.',
      'Each acquisition gets a fencing token, so the resource can reject writes from a former owner.',
    ],
    code: {
      dotnet: `using Kahuna.Client;

{connect}

await using KahunaLock jobLock = await client.GetOrCreateLock(
    "jobs/invoice-2048",
    expiry: TimeSpan.FromSeconds(30),
    wait: TimeSpan.FromSeconds(5),
    retry: TimeSpan.FromMilliseconds(200)
);

if (jobLock.IsAcquired)
{
    // Pass the token to the resource you protect
    await ProcessInvoice(2048, jobLock.FencingToken);
}

// The lock is released when jobLock is disposed`,
      typescript: `import { KahunaClient } from "kahuna-client";

{connect}

await using jobLock = await client.acquireLock("jobs/invoice-2048", {
  expiry: 30_000,
  wait: 5_000,
  retry: 200
});

if (jobLock.acquired) {
  // Pass the token to the resource you protect
  await processInvoice(2048, jobLock.fencingToken);
}

// The lock is released when jobLock is disposed`,
    },
  },
  {
    id: 'keyvalue',
    icon: 'database',
    title: 'Key/value store',
    hint: 'Revisions, compare-and-set',
    file: {dotnet: 'FeatureFlags.cs', typescript: 'feature-flags.ts'},
    docs: '/docs/distributed-keyvalue-store/',
    docsLabel: 'Read the key/value guide',
    points: [
      'Every write returns a revision number for the key.',
      'Compare-and-set writes only if the key still has the revision you read, so two clients cannot silently overwrite each other.',
      'Choose persistent or ephemeral durability for each key.',
    ],
    code: {
      dotnet: `using Kahuna.Client;

{connect}

await client.SetKeyValue("config/search/enabled", "true");

KahunaKeyValue flag = await client.GetKeyValue("config/search/enabled");
Console.WriteLine($"{flag.ValueAsString()} at revision {flag.Revision}");

// Write only if nobody changed the flag since this read
KahunaKeyValue update = await client.TryCompareRevisionAndSetKeyValue(
    "config/search/enabled", "false", flag.Revision);

if (!update.Success)
    Console.WriteLine("Another client changed the flag first");`,
      typescript: `import { KahunaClient } from "kahuna-client";

{connect}

await client.set("config/search/enabled", "true");

const flag = await client.get("config/search/enabled");
console.log(flag.valueAsString(), "at revision", flag.revision);

// Write only if nobody changed the flag since this read
const update = await client.compareRevisionAndSet(
  "config/search/enabled", "false", flag.revision
);

if (!update.success) {
  console.log("Another client changed the flag first");
}`,
    },
  },
  {
    id: 'sequences',
    icon: 'hash',
    title: 'Sequences',
    hint: 'Ordered, retry-safe IDs',
    file: {dotnet: 'Orders.cs', typescript: 'orders.ts'},
    docs: '/docs/distributed-sequencer/',
    docsLabel: 'Read the sequencer guide',
    points: [
      'Every caller gets a unique, increasing order number, no matter which service asks.',
      'After a timeout, retry with the same idempotency key: you get the original value back, not a second one.',
      'Reserve a block of values in one call for bulk imports.',
    ],
    code: {
      dotnet: `using Kahuna.Client;

{connect}

// Once, when you deploy
await client.CreateSequence("orders", initialValue: 1000, increment: 1);

// A retry with the same key returns the same ID
long orderId = await client.NextSequenceValue(
    "orders", idempotencyKey: $"checkout-{cartId}");

// Reserve 100 IDs in one call for a bulk import
KahunaSequenceRange batch = await client.ReserveSequenceRange(
    "orders", count: 100, idempotencyKey: "import-batch-456");

Console.WriteLine($"{orderId}, {batch.Start}..{batch.End}");`,
      typescript: `import { KahunaClient } from "kahuna-client";

{connect}

// Once, when you deploy
await client.createSequence("orders", { initialValue: 1000, increment: 1 });

// A retry with the same key returns the same ID
const orderId = await client.nextSequenceValue("orders", {
  idempotencyKey: \`checkout-\${cartId}\`
});

// Reserve 100 IDs in one call for a bulk import
const batch = await client.reserveSequenceRange("orders", 100, {
  idempotencyKey: "import-batch-456"
});

console.log(orderId, batch.start, batch.end);`,
    },
  },
  {
    id: 'transactions',
    icon: 'layers',
    title: 'Transactions',
    hint: 'Multi-key, all or nothing',
    file: {dotnet: 'Transfer.cs', typescript: 'transfer.ts'},
    docs: '/docs/distributed-keyvalue-store/transactions/',
    docsLabel: 'Read the transactions guide',
    points: [
      'Both balances change together or neither changes, even when the keys live on different partitions.',
      'Pessimistic locking keeps other writers away from the two wallets until the commit.',
      'The helper retries conflicts with a jittered backoff. Use it only for work that is safe to repeat.',
    ],
    code: {
      dotnet: `using Kahuna.Client;
using Kahuna.Shared.KeyValue;

{connect}

KahunaTransactionOptions options = new()
{
    Locking = KeyValueTransactionLocking.Pessimistic,
    Timeout = 5000
};

await client.RetryableTransaction(options, async (tx, ct) =>
{
    KahunaKeyValue alice = await tx.GetKeyValue("wallets/alice");
    KahunaKeyValue bob = await tx.GetKeyValue("wallets/bob");

    if (alice.ValueAsLong() >= 50)
    {
        await tx.SetKeyValue("wallets/alice", (alice.ValueAsLong() - 50).ToString());
        await tx.SetKeyValue("wallets/bob", (bob.ValueAsLong() + 50).ToString());
    }

    await tx.Commit();
});`,
      typescript: `import { KahunaClient } from "kahuna-client";

{connect}

await client.withTransaction(
  { locking: "pessimistic", timeout: 5_000 },
  async (tx) => {
    const alice = await tx.get("wallets/alice");
    const bob = await tx.get("wallets/bob");

    if (alice.valueAsNumber() >= 50) {
      await tx.set("wallets/alice", String(alice.valueAsNumber() - 50));
      await tx.set("wallets/bob", String(bob.valueAsNumber() + 50));
    }

    await tx.commit();
  }
);`,
    },
  },
  {
    id: 'scripts',
    icon: 'code',
    title: 'Kahuna Script',
    hint: 'Server-side logic',
    file: {dotnet: 'Inventory.cs', typescript: 'inventory.ts'},
    docs: '/docs/scripts/',
    docsLabel: 'Read the Kahuna Script guide',
    points: [
      'Read, check, and write stock in one round trip, next to the data.',
      'Every script is a transaction: a throw rolls back all of its changes.',
      'Load the script once. The server reuses its plan, and parameters keep it safe from injection.',
    ],
    code: {
      dotnet: `using Kahuna.Client;

{connect}

// Parsed and planned once, reused on every call
KahunaTransactionScript reserveStock = client.LoadTransactionScript("""
    let stock = get @sku
    if to_int(stock) < to_int(@qty) then
      throw "out of stock"
    end
    set @sku to_int(stock) - to_int(@qty)
    """);

// Throws a KahunaException when the script throws
await reserveStock.Run([
    new() { Key = "@sku", Value = "inventory/sku-42" },
    new() { Key = "@qty", Value = "2" }
]);`,
      typescript: `import { KahunaClient } from "kahuna-client";

{connect}

// Parsed and planned once, reused on every call
const reserveStock = client.loadScript(\`
let stock = get @sku
if to_int(stock) < to_int(@qty) then
  throw "out of stock"
end
set @sku to_int(stock) - to_int(@qty)
\`);

// Rejects with a KahunaError when the script throws
await reserveStock.run({
  parameters: [
    { key: "@sku", value: "inventory/sku-42" },
    { key: "@qty", value: "2" }
  ]
});`,
    },
  },
];

export const languages = [
  {id: 'dotnet', label: '.NET', prism: 'csharp'},
  {id: 'typescript', label: 'TypeScript', prism: 'typescript'},
];

// Builds the final code and returns the 0-based line range of the connection block.
export function buildCode(sample, topology, language) {
  const body = sample.code[language];
  const connect = connections[topology][language];
  const before = body.slice(0, body.indexOf('{connect}'));
  const start = before.split('\n').length - 1;
  const end = start + connect.split('\n').length - 1;
  return {code: body.replace('{connect}', connect), connectRange: [start, end]};
}
