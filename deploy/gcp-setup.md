# Deploying virtax-pulse on a Single GCP Free Trial VM

This guide deploys a real single-node Virtax cluster with `virtax-pulse` using a GCP Intel nested-virtualization VM running `ubuntu-2604-lts-amd64` (which ships Kernel 7.0 out of the box, matching Virtax's 6.17+ requirement).

Cost note: a single `n2-standard-4` VM fits inside GCP Free Trial's 8-vCPU concurrency cap and consumes only free trial credits when you do not upgrade to a paid billing account. Delete the VM and firewall rule when done.

## 1. Create a VPC Firewall Rule

Allow SSH (22), Virtax Control API (7400), HTTP/HTTPS ingress (80, 443), and public ports (30000 to 32767):

```bash
gcloud compute firewall-rules create virtax-pulse-allow \
  --network=default \
  --allow=tcp:22,tcp:80,tcp:443,tcp:7400,tcp:30000-32767,udp:30000-32767 \
  --target-tags=virtax-node
```

## 2. Create the Nested-Virtualization VM

```bash
gcloud compute instances create virtax-pulse-1 \
  --zone=us-central1-a \
  --machine-type=n2-standard-4 \
  --enable-nested-virtualization \
  --can-ip-forward \
  --image-family=ubuntu-2604-lts-amd64 \
  --image-project=ubuntu-os-cloud \
  --boot-disk-size=100GB \
  --boot-disk-type=pd-balanced \
  --tags=virtax-node
```

## 3. Verify KVM and Kernel Inside the VM

```bash
gcloud compute ssh virtax-pulse-1 --zone=us-central1-a --command="uname -r && ls -l /dev/kvm && ip -br -4 addr"
```

Expected output:
- Kernel `7.x` (must be `>= 6.17`)
- `/dev/kvm` exists
- Primary interface (`ens4` or similar) shows an internal IPv4 address (for example `10.128.0.2`)

## 4. Install Virtax + virtax-pulse

1. Download the `virtax-install` binary for your workstation (Windows x86-64, macOS arm64, or Linux) from `https://storage.googleapis.com/virtax-releases`.
2. Build and push the two OCI images from this repo (or build locally on the VM with Docker and a local registry):
   ```bash
   docker build -f deploy/Dockerfile.host -t ghcr.io/kittenlabsxrm-web/virtax-pulse-host:0.1.0 .
   docker build -f deploy/Dockerfile.guest -t ghcr.io/kittenlabsxrm-web/virtax-pulse-guest:0.1.0 .
   ```
3. Copy `deploy/cluster.single-node.toml`, replace the placeholders:
   - `REPLACE_WITH_SSH_USER@REPLACE_WITH_SSH_HOST`: your SSH user and VM external IP
   - `REPLACE_WITH_VM_INTERNAL_IP`: the internal IP from `ip -br -4 addr`
   - `REPLACE_WITH_32_BYTE_RANDOM_SECRET`: output of `openssl rand -hex 32`
4. Run dry-run and deploy:
   ```bash
   virtax-install up deploy/cluster.single-node.toml --dry-run
   virtax-install up deploy/cluster.single-node.toml
   ```

## 5. Run Live Verification

On the cluster (using the API endpoint and operator API key from `.virtax-state/`):

```bash
export VIRTAX_API=<control-api-endpoint>
export VIRTAX_API_KEY=<operator-api-key>

vx host-service list
vx guest-service list
node dist/src/cli/index.js status
node dist/src/cli/index.js fork <machine-id> --count 5 --network <net-id>
node dist/src/cli/index.js hibernate-bench <machine-id>
```

Inside a guest microVM with the `pulse` service attached:

```bash
TOKEN=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 300")
curl -fsS http://169.254.169.254/latest/meta-data/identity/document \
  -H "X-aws-ec2-metadata-token: $TOKEN"
curl -fsS http://169.254.169.254/latest/meta-data/guest/hooks \
  -H "X-aws-ec2-metadata-token: $TOKEN"
```

## 6. Clean Up (Avoid Unnecessary Credit Burn)

```bash
gcloud compute instances delete virtax-pulse-1 --zone=us-central1-a --quiet
gcloud compute firewall-rules delete virtax-pulse-allow --quiet
```
