# Node Transport Security

Kahuna nodes trust each other. They replicate [Raft](/docs/glossary/#raft) log entries and forward client requests, and they take part in each other's transactions. If nodes don't authenticate, any process that can reach a node's internal ports could pose as a peer. It could then send forged replication or transaction messages to the node. Node transport security makes each node prove its identity before peers accept its traffic.

Kahuna can authenticate node-to-node traffic with mutual TLS (mTLS), where both ends of a connection present a certificate. In `MutualTls` mode, each node presents a certificate to peers and verifies the peer certificate's thumbprint, a SHA-256 hash that identifies one certificate, before accepting internal traffic.

Use this for production clusters where the Raft port or internal Kahuna gRPC calls could be reached by anything other than trusted nodes.

## What It Protects

| Traffic | `MutualTls` | `SharedSecret` |
|---------|-------------|----------------|
| Raft traffic | Authenticated | Authenticated |
| Key/value and lock forwarding | Authenticated | Not authenticated |
| Sequence forwarding | Authenticated | Not authenticated |
| Internal [two-phase commit](/docs/glossary/#two-phase-commit-2pc) participant calls | Authenticated | Not authenticated |
| Application clients and CLI calls | Not covered | Not covered |

`SharedSecret` protects Raft only. Use `MutualTls` when you need full node-to-node coverage.

Administrative HTTP and gRPC surfaces are application-facing. Configure [admin authorization](/docs/admin-operations-authorization/) to require a key for changes such as membership changes and backups. Read-only views, such as the dashboard and health endpoints, remain ungated. Ordinary data access is also ungated. Protect the reachability of these surfaces with network controls.

## Basic Setup

Each node needs these certificates and thumbprints.

- an HTTPS certificate for the listener
- a client certificate to present to peers, or the same certificate reused as the client certificate
- the SHA-256 thumbprints of the peer client certificates that it trusts
- the SHA-256 thumbprints of the peer server certificates that it pins when it dials peers. Pinning means that only those certificates are valid for peers, even if the system trust store has others.

```bash
kahuna-server \
  --initial-cluster node2:8082 node3:8082 \
  --raft-host node1 \
  --raft-port 8082 \
  --https-certificate /etc/kahuna/node1.pfx \
  --https-ports 2071 8082 \
  --node-auth-mode MutualTls \
  --trusted-client-cert-thumbprint <node1> <node2> <node3> \
  --trusted-server-cert-thumbprint <node1> <node2> <node3> \
  --advertised-client-endpoint https://node1:2071 \
  --disable-peer-endpoint-advertisement
```

Point peers at the cluster listener. Point applications at an application listener. A normal `KahunaClient` cannot complete the client-certificate handshake required by the cluster listener.

## Flags

The `MutualTls` setup above uses these flags.

| Flag | Default | Meaning |
|------|---------|---------|
| `--node-auth-mode` | `Disabled` | Node authentication mode: `Disabled`, `SharedSecret`, or `MutualTls`. |
| `--client-certificate` | `--https-certificate` | PKCS#12 certificate this node presents to peers in `MutualTls` mode. `--client-certificate-password` defaults to `--https-certificate-password`. |
| `--trusted-client-cert-thumbprint` | none | SHA-256 thumbprints of the peer certificates that this node trusts. |
| `--trusted-server-cert-thumbprint` | system trust store | SHA-256 thumbprints this node pins when dialing peers. |

`SharedSecret` options (`--node-shared-secret`, `--node-auth-header`, `--node-auth-clock-skew`) and `--node-require-tls` (default `true`) are listed in [Server Configuration: Node Transport Security](/docs/server-configuration/#node-transport-security). Listener flags such as `--allow-plaintext-listener` are in [Network and TLS](/docs/server-configuration/#network-and-tls).

Thumbprints are SHA-256 fingerprints of the DER-encoded certificate. Letter case and separators, such as colons or spaces, are ignored.

```bash
openssl x509 -in node1.crt -noout -fingerprint -sha256
openssl pkcs12 -in node1.pfx -nokeys -passin pass: \
  | openssl x509 -noout -fingerprint -sha256
```

## Listener Behavior

When `MutualTls` is enabled, the node splits its HTTPS ports. One port is a cluster listener for peers, and the other ports are application listeners for clients.

```mermaid
flowchart LR
    P[Peer nodes]
    A[Applications and CLI]
    subgraph K[Kahuna node]
        CL["Cluster listener<br/>--raft-port"]
        AL["Application listener<br/>other --https-ports"]
    end
    P -->|mutual TLS| CL
    A -->|server TLS| AL
```

| Listener | Behavior |
|----------|----------|
| HTTPS port equal to `--raft-port` | Cluster listener. Requires client certificates from peers. |
| Other `--https-ports` | Application listeners. Server TLS only. |
| `--http-ports` | Not bound unless `--allow-plaintext-listener` is set. |
| `--grpc-cleartext-ports` | Not bound unless `--allow-plaintext-listener` is set. |
| `--native-ports` | Application listeners. Server TLS only. |
| `--native-cleartext-ports` | Bound only with `--allow-plaintext-listener` when a certificate is configured. |

Kahuna also stops binding cleartext listeners whenever an HTTPS certificate is configured, unless `--allow-plaintext-listener` is set. This applies outside `MutualTls` too.

## Routing Hints

[Routing hints](/docs/client-routing/) are advisory endpoints that servers return in responses. Clients use them to call the node that owns a key directly. Hints should advertise application endpoints that clients can reach. Don't advertise the mTLS cluster listener.

In mTLS deployments, set `--advertised-client-endpoint` on all nodes. Also use `--disable-peer-endpoint-advertisement`, unless peer application URLs can be derived safely. You can also disable hints with `--disable-routing-hints`.

## Certificate Rotation

Certificates are loaded at startup. This means that a rotation requires rolling restarts.

1. Add the new certificate thumbprints to the trusted client and server thumbprint lists of all nodes.
2. Restart nodes one at a time.
3. Switch the rotating node to the new certificate.
4. Restart that node.
5. Remove the old thumbprints from all nodes.
6. Restart nodes one at a time.

Use one certificate per node in production. A shared certificate proves cluster membership but cannot identify or revoke one node independently.

## Startup Checks

A node doesn't start when `MutualTls` is configured and one of these items is missing.

- An HTTPS certificate
- Trusted client thumbprints
- HTTPS Raft schemes
- An HTTPS listener on `--raft-port`

A node also doesn't start with `MutualTls` and `--raft-allow-insecure-certificate-validation` together. Pinned peer identity and insecure validation conflict.

If a node-only call is refused, the receiving node logs the reason, for example `CertificateRequired` or `CertificateUntrusted`.
