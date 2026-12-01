# Deploy Software Factory on K3s

Software Factory uses an external PostgreSQL database for configuration versions, jobs, leases, and approvals. The K3s manifests run two API replicas and two worker replicas. Install the bridge and Codex daemon on a separate host using the [host deployment guide](../host/README.md).

## Prepare the configuration and credentials

Copy `deploy/config.example.yaml` and enter the GitHub App installation IDs, numeric repository IDs, approvers, and rules. Enable `modelAccess` only for repositories authorized to send content to the selected models. Replace the `defaultModel` and per-check `models` examples with model IDs available to Codex on the host.

Install the GitHub App on the repositories you intend to monitor. Enable the App permissions that correspond to your configured features. [GitHub App permissions](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app)

| Repository permission | Access | Used for |
| --- | --- | --- |
| Metadata | Read | Verifying repository identity and visibility |
| Contents | Read | Push webhooks, refs, commits, trees, blobs, and comparisons |
| Pull requests | Read | Pull request webhooks |
| Actions | Read | Recent workflow run evidence |
| Issues | Read or write | Use read for Issue webhooks and proposal collection. Enable write when the platform publishes findings. |

Build the image and push it to a registry the cluster can access. Set both `image` fields in `platform.yaml` to the published digest. Provision PostgreSQL and give the application account access to create and update its tables in the application database.

Prepare the App private key, webhook secrets, operator authentication JSON, and bridge client certificates outside Kubernetes. The operator file uses `{"users":{"username":"token"},"admins":["username"]}`. Use a separate high-entropy token for each operator. The webhook file contains a JSON array of secret strings between 24 and 512 bytes each. Keep these files in a restricted directory and store just the connection URI in the `database-url` file, with no trailing newline.

Set `SF_CREDENTIALS` to that directory. `SF_GITHUB_APP_ID` is the App's numeric ID and `SF_GITHUB_BOT_LOGIN` is its login including `[bot]`. For a single Codex account, set `SF_BRIDGE_URL` to a private HTTPS address that workers can reach. The hostname in that URL must match the bridge certificate's subject alternative name. For a multi-account installation, replace the `software-factory-bridge` registration below with the account registry Secret in the next section.

```sh
kubectl apply -f deploy/k3s/namespace.yaml

kubectl -n software-factory create configmap software-factory-config \
  --from-file=config.yaml=/path/to/config.yaml

kubectl -n software-factory create secret generic software-factory-db \
  --from-file=url="$SF_CREDENTIALS/database-url"
kubectl -n software-factory create secret generic software-factory-github \
  --from-literal=app-id="$SF_GITHUB_APP_ID" \
  --from-literal=bot-login="$SF_GITHUB_BOT_LOGIN" \
  --from-file=app.pem="$SF_CREDENTIALS/app.pem"
kubectl -n software-factory create secret generic software-factory-api \
  --from-file=webhook.json="$SF_CREDENTIALS/webhook.json" \
  --from-file=auth.json="$SF_CREDENTIALS/auth.json"
kubectl -n software-factory create secret generic software-factory-bridge \
  --from-literal=url="$SF_BRIDGE_URL" \
  --from-file=ca.crt="$SF_CREDENTIALS/bridge-ca.crt" \
  --from-file=client.crt="$SF_CREDENTIALS/bridge-client.crt" \
  --from-file=client.key="$SF_CREDENTIALS/bridge-client.key"

kubectl apply -k deploy/k3s
kubectl -n software-factory rollout status deployment/software-factory-api
kubectl -n software-factory rollout status deployment/software-factory-worker
```

## Route reviews to multiple Codex accounts

Run one bridge and one Codex daemon per account. Give each pair its own `CODEX_HOME`, authentication, listener, and checkpoint storage. Register the worker client certificate with each bridge for the repository IDs it may review. Keep Codex account credentials on the bridge hosts.

Copy [the account registry example](../codex-accounts.example.json) to `$SF_CREDENTIALS/accounts.json`. Replace the sample URLs with the private HTTPS bridge addresses. The JSON paths below refer to files as mounted inside the worker pods. Adjust the Secret keys and JSON paths together when you add accounts.

```sh
kubectl -n software-factory create secret generic software-factory-bridge-accounts \
  --from-literal=config-path=/etc/software-factory/bridge-accounts/accounts.json \
  --from-file=accounts.json="$SF_CREDENTIALS/accounts.json" \
  --from-file=primary-ca.crt="$SF_CREDENTIALS/primary-ca.crt" \
  --from-file=primary-client.crt="$SF_CREDENTIALS/primary-client.crt" \
  --from-file=primary-client.key="$SF_CREDENTIALS/primary-client.key" \
  --from-file=secondary-ca.crt="$SF_CREDENTIALS/secondary-ca.crt" \
  --from-file=secondary-client.crt="$SF_CREDENTIALS/secondary-client.crt" \
  --from-file=secondary-client.key="$SF_CREDENTIALS/secondary-client.key" \
  --dry-run=client -o yaml | kubectl apply -f -
```

The `config-path` key sets `SOFTWARE_FACTORY_BRIDGE_ACCOUNTS_FILE` for new worker pods. When enabling multi-account mode on a running cluster, run `kubectl -n software-factory rollout restart deployment/software-factory-worker` and wait for the worker rollout before activating rules that select named accounts. The existing single-bridge settings apply to worker pods started without that key.

Set `codexAccount` on a profile to route its reviews to an account alias. Profiles without a selection use the repository's `codexAccount`, then the registry's `default` alias. The sample configuration shows `primary` at repository level and `secondary` on the periodic review profile. Only repositories with `modelAccess` enabled send content to the selected bridge.

Workers reload the mounted account registry when they claim a new review attempt and keep the selected bridge for that attempt. TLS files at the configured paths are read again for requests. An unavailable account yields a partial report when the review exhausts its attempts. To move work to another account, assign a new alias in a new configuration revision. Keep the prior alias bound to its original identity while work assigned to it remains active.

## Set up webhook and operator access

The Kustomize configuration leaves public ingress disabled. If you use the Traefik controller bundled with K3s, set the public hostname and TLS Secret in `ingress.example.yaml`, then apply that file separately. Its public route exposes only `/webhooks/github`. Enter the matching HTTPS URL in the GitHub App webhook settings and subscribe to the push, pull request, Issue, and Issue comment events used by your rules. [K3s networking services](https://docs.k3s.io/networking/networking-services)

Keep operator and approval endpoints on the internal API Service. An authorized operator can access it with `kubectl -n software-factory port-forward service/software-factory-api 8080:8080`. Restrict the bridge listener at the host firewall to the worker network.

## Apply configuration updates

Increase `revision` on each edit. Keep the ConfigMap name and file key stable so the kubelet can refresh the mounted directory. The API validates the new configuration before activating it. Jobs keep the configuration revision assigned when they entered the queue. Allow for both kubelet propagation and the API's reload interval. To roll back, submit the previous configuration with a new, higher revision. [Kubernetes ConfigMaps](https://kubernetes.io/docs/concepts/configuration/configmap/)

```sh
kubectl -n software-factory create configmap software-factory-config \
  --from-file=config.yaml=/path/to/config.yaml --dry-run=client -o yaml \
  | kubectl apply -f -
```

When rotating mounted webhook secrets or bridge certificates, establish an overlap for the old and new credentials before switching the sender or client. Pods read the database URL, App ID, bot login, and bridge URL from environment variables at startup. After changing these values, roll the relevant Deployment and wait for the new pods to become ready. Use the same rolling strategy when updating the image. Two replicas support rolling replacement on a single K3s node. Recovery from a node failure depends on node placement and the availability of PostgreSQL and the bridge host. [Kubernetes Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/)
