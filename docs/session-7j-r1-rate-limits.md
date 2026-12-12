# Session 7J-R1 request limits

This application-only revision starts at `06aef11ce5f24927f7735610fce01b82b9fde82b`.

| Request class | Budget per client |
| --- | --- |
| Ordinary browsing | 1,000 requests per 15 minutes |
| Login POST | 30 attempts per 15 minutes |
| Other writes and download requests | 100 requests per 15 minutes |
| Canonical resumable chunk PUT | 120 requests per minute |
| Registration | Existing additional limit of 5 attempts per 15 minutes |

Each general request class has its own window and counter. Exhaustion returns HTTP 429, standard RateLimit headers and Retry-After. Limits remain in memory and reset when the application process restarts. This layout assumes the current single application instance.

For rate limiting, production resolves the existing `nginx` service name on startup. A single valid forwarded IP is used only on a direct socket connection from one of those resolved addresses. The reviewed Nginx configuration replaces forwarding headers with the address supplied by the trusted Tailscale ingress. Direct peers and malformed or multiple forwarded addresses use the socket address. Stable, verified Tailscale IPv6 device addresses get individual buckets. Other IPv6 peers retain the library's default subnet grouping. Shared devices or network identities can still share a bucket. If Nginx DNS cannot be resolved, the app logs a warning and uses socket addresses. Recheck the proxy identity after any later proxy address change and restart only app under separate approval to resolve the new address. [Express proxy guidance](https://expressjs.com/guide/behind-proxies/) ? [Tailscale IPv6 addresses](https://tailscale.com/docs/concepts/ipv6)

## Deployment and recovery

Use the existing [Session 7J application-only procedure](session-7j-application-upgrade.md) for the coherent checkpoint, exact image selection, zero published ports and storage compatibility. Preserve the live `portal` project and `portal_default`, Nginx/Unix socket/Tailscale configuration, Redis, CouchDB, sessions and storage UUID. Update only the app image and recreate only app with `up -d --no-deps --force-recreate --pull never app` using the authoritative protected configuration. Verify health, infrastructure IDs, network ID and all host port bindings.

On the separately approved NAS test, use two authorized devices through the real HTTPS route. Confirm ordinary navigation reports the 1,000/900 policy and one device's request advances its own counter. Confirm the login and chunk policies without exhausting a production account or shared link. Verify normal login, CSRF rejection, a small resumable disposable upload and its integrity. Inspect existing project and lifecycle visibility with approved disposable fixtures and retain live results.

7J-R1 changes no database schema, storage journal or lifecycle state. An app-only return to the exact previously deployed 7J image preserves 7J data compatibility, subject to the established maintenance and checkpoint procedure. The existing downgrade restrictions to pre-7J images still apply, including the separate ACL-v2 restriction on v1-only images. Preserve CouchDB and managed storage as a coherent generation for recovery.
