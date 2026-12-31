**源头中转 [yeclaw.cc](https://www.yeclaw.cc/?aff=NQ7VQ4Q8)**

# Team Workspace for Sub2API v0.2.34

[Chinese deployment guide](Sub2联部署指南.md) · [Offline handbook](部署指南.html) · [License and attribution](NOTICE.md)

Use one existing Sub2API installation to manage employees, API keys, approved groups, model access, project budgets, usage reports, chat and image generation. Install this service separately from Sub2API. Keep a single workspace instance for each database. No other yeclaw add-on is required.

This release targets [Sub2API v0.2.34](https://github.com/Wei-Shaw/sub2api/tree/73c6954c498473e98a166d2143d5653dae8458d3). The workspace database objects, billing rules and application services are unchanged from v0.1.0. If you are upgrading an existing v0.1.0, v0.2.32 or v0.2.33 workspace, keep the existing workspace credentials, database and volumes. Recheck compatibility after upgrading Sub2API. Skip the first-time initialization steps.

## 1. Verify the download

Download both release assets into the same directory. On Linux run the following commands before editing any file. Keep dotfiles.

```bash
set -eu
sha256sum -c sub2api-team-workspace-v0.2.34.zip.sha256
unzip sub2api-team-workspace-v0.2.34.zip
cd sub2api-team-workspace-v0.2.34
sha256sum -c SHA256SUMS
python3 deploy.py verify-files
```

Use Python 3.10 or later, Docker Engine and Docker Compose with support for `up --wait` and `pull --policy`. The first build requires access to the dependency registries or an equivalent local mirror.

## 2. Try the isolated sandbox

```bash
python3 deploy.py sandbox
python3 deploy.py smoke
python3 deploy.py sandbox-status
```

Open `http://127.0.0.1:17861/workspace/` from the host. The sandbox administrator is `演示管理员`. Read the generated local password privately from `.sandbox/owner_password`. Keep the demo on loopback. The smoke test uses a throwaway database and a mock upstream. Stop the sandbox with `python3 deploy.py sandbox-down`. Its volumes remain available.

## 3. Prepare the existing Sub2API deployment

1. Back up the database and roles, verify restoration in a separate environment and record the existing network, volume names and image IDs. Use PostgreSQL 15 or later. The workspace uses the Sub2API database and internal API. It does not connect directly to Redis.
2. Create a dedicated, active, ordinary Sub2API user with no keys or usage history. Select an active standard text group and, if needed, a separate image group. Keep restricted groups separate from the default group.
3. Choose a dedicated HTTPS hostname and place a reverse proxy in front of the loopback port. Use the supplied [example](nginx/https.conf.example) as a starting point. Direct access to the original Sub2API gateway can bypass workspace model restrictions. Limit access to the workspace gateway for employees.
4. On a **first installation only**, run `python3 deploy.py init`. Save the generated service and initial administrator passwords privately. Edit the generated `.env` using [.env.example](.env.example). Leave passwords and API keys out of that file.

| Setting | Meaning |
| --- | --- |
| `PUBLIC_ORIGIN` | Exact HTTPS origin with no path or trailing slash |
| `SUB2_NETWORK` and `SUB2_API` | Existing Docker network and internal Sub2API origin, without `/v1` |
| `PGHOST`, `PGPORT`, `PGDATABASE`, `PG_INSTALL_USER`, `PGSSLMODE` | Database connection used for preflight and installation |
| `SUB2_USER_ID` and `DEFAULT_GROUP_ID` | Dedicated ordinary account and its text group |
| `IMAGE_GROUP_ID`, `OPEN_GROUP_IDS` and `RESTRICTED_GROUP_IDS` | Optional image group and additional access choices |
| `COST_SOURCE` and `UNIT_TO_CNY` | Source amount and conversion factor. Verify against a sample transaction before binding the instance |

Keep the same identity, group definitions, administrator identity and accounting settings on later installations. Changing these values on an existing workspace requires a planned migration.

## 4. Check and install

Run from the extracted directory. Enter the installation password through the local prompt and keep the generated credentials private.

```bash
python3 deploy.py db-password
python3 deploy.py check
```

Confirm the intended database, user, groups, billing fields, key invalidation triggers and permissions. Stop if the read-only check fails. A first install adds workspace schemas and roles and issues a dedicated key. Run the install only after checking the backup.

```bash
python3 deploy.py install
python3 deploy.py status
```

Expose the workspace on `/workspace/` and the model gateway on `/v1` of the same hostname. Forward streaming responses without buffering. Keep the private services and database ports off the public network. Check HTTPS and the browser origin before signing in. See sections 5–8 of the [Chinese handbook](Sub2联部署指南.md) for the full procedure.

## 5. Verify and maintain

- Test staff approval, group grants, key revocation, project membership, quota suspension and a small request with an authorized test account. Confirm the model list, response mode and usage on both sides. The employee API accepts HTTP and SSE with explicit model names. External WebSocket and multipart forwarding are unsupported.
- Balances and budgets follow asynchronous usage synchronization. In-flight work can finish after a threshold. Keep any strict limits enforced in Sub2API. The workspace reads the selected cost column. It never sets the new group-level 8K image price.
- Before an upgrade, preserve the original directory, configuration, service credentials, custom files, images and both tool volumes. Validate the new release separately. Stop the old workspace before starting a replacement. Reuse the existing configuration and secrets, run the preflight again, then verify the application and billing reports.
- To stop the service run `python3 deploy.py down`. This leaves the database, keys and named volumes intact. To roll back the application, use the previous compatible images and matching configuration. Reconcile transactions since the backup before any database recovery.

## Verification scope

The release was checked against 309 official migrations on PostgreSQL 17.12. The sandbox and a separate migrated database each passed 14 application scenarios with synthetic users and a local model simulator. The second run also checked isolation of five usage rows and preservation of four group image prices. Both Compose configurations passed validation. The tests ran local processes without a Docker daemon, public DNS, external email, payment or real model calls.
