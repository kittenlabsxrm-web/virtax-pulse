# Deploying virtax-pulse on a Single AWS Free Tier EC2 VM

This guide deploys a real single-node Virtax cluster with `virtax-pulse` on AWS using a Free-Tier-eligible nested-virtualization EC2 instance (`m7i-flex.large`, 2 vCPU, 8 GiB RAM) running Ubuntu 26.04 LTS (which ships Kernel `7.0.x` out of the box, satisfying Virtax's `6.17+` requirement).

Cost note: `m7i-flex.large` is eligible on the AWS Free Plan (which includes promotional credits on new accounts). Do not upgrade to a paid plan unless intended. Stop or terminate the instance and delete the security group when finished.

## 1. Create Key Pair and Locked-Down Security Group

Replace `<MY_PUBLIC_IP>` with your workstation's public IPv4 address:

```bash
export AWS_REGION=us-west-2
export MY_CIDR="<MY_PUBLIC_IP>/32"

aws ec2 create-key-pair \
  --region "$AWS_REGION" \
  --key-name virtax-pulse-key \
  --key-type ed25519 \
  --query "KeyMaterial" --output text > virtax-aws-key.pem
chmod 600 virtax-aws-key.pem

VPC_ID=$(aws ec2 describe-vpcs --region "$AWS_REGION" --filters "Name=isDefault,Values=true" --query "Vpcs[0].VpcId" --output text)
SG_ID=$(aws ec2 create-security-group \
  --region "$AWS_REGION" \
  --group-name virtax-pulse-sg \
  --description "Isolated SG for virtax-pulse test host" \
  --vpc-id "$VPC_ID" \
  --query "GroupId" --output text)

for PORT in 22 80 443 7400; do
  aws ec2 authorize-security-group-ingress --region "$AWS_REGION" --group-id "$SG_ID" \
    --protocol tcp --port "$PORT" --cidr "$MY_CIDR"
done
aws ec2 authorize-security-group-ingress --region "$AWS_REGION" --group-id "$SG_ID" \
  --protocol tcp --port 30000-32767 --cidr "$MY_CIDR"
aws ec2 authorize-security-group-ingress --region "$AWS_REGION" --group-id "$SG_ID" \
  --protocol udp --port 30000-32767 --cidr "$MY_CIDR"
```

## 2. Launch Nested-Virtualization EC2 Instance

```bash
AMI_ID=$(aws ssm get-parameter --region "$AWS_REGION" \
  --name "/aws/service/canonical/ubuntu/server/26.04/stable/current/amd64/hvm/ebs-gp3/ami-id" \
  --query "Parameter.Value" --output text)

INSTANCE_ID=$(aws ec2 run-instances \
  --region "$AWS_REGION" \
  --image-id "$AMI_ID" \
  --instance-type m7i-flex.large \
  --cpu-options "NestedVirtualization=enabled" \
  --key-name virtax-pulse-key \
  --security-group-ids "$SG_ID" \
  --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":80,"VolumeType":"gp3","DeleteOnTermination":true}}]' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=virtax-pulse-node},{Key=project,Value=virtax-pulse}]' \
  --query "Instances[0].InstanceId" --output text)

aws ec2 wait instance-running --region "$AWS_REGION" --instance-ids "$INSTANCE_ID"
aws ec2 describe-instances --region "$AWS_REGION" --instance-ids "$INSTANCE_ID" \
  --query "Reservations[0].Instances[0].{PublicIp:PublicIpAddress,PrivateIp:PrivateIpAddress}"
```

## 3. Verify Kernel, `/dev/kvm`, and Primary Interface

```bash
ssh -i virtax-aws-key.pem ubuntu@<PUBLIC_IP> "uname -r && ls -l /dev/kvm && ip -br -4 addr"
```

Expect kernel `7.0.x-aws`, `/dev/kvm` present, and a primary interface (for example `enp39s0`) holding the instance's private IPv4 address.

## 4. Install Virtax + Local Registry + `virtax-pulse`

1. Install Docker and start a loopback-only OCI registry on the EC2 host (`127.0.0.1:5000`):
   ```bash
   sudo apt-get update && sudo apt-get install -y docker.io
   sudo docker run -d --restart=always -p 127.0.0.1:5000:5000 --name virtax-reg registry:2
   ```
2. Build and push both images from this repository:
   ```bash
   docker build -f deploy/Dockerfile.host -t 127.0.0.1:5000/virtax-pulse-host:0.1.0 .
   docker build -f deploy/Dockerfile.guest -t 127.0.0.1:5000/virtax-pulse-guest:0.1.0 .
   docker push 127.0.0.1:5000/virtax-pulse-host:0.1.0
   docker push 127.0.0.1:5000/virtax-pulse-guest:0.1.0
   ```
3. Copy `deploy/cluster.single-node.toml`, update:
   - `ssh`, `at`, `ranges`, and `ingress.addresses` to match your host SSH alias and private IPv4
   - `[cluster.worker] outside` to match the primary interface (for example `enp39s0`)
   - Service image tags to `127.0.0.1:5000/virtax-pulse-host:0.1.0` and `127.0.0.1:5000/virtax-pulse-guest:0.1.0`
   - `config.tokenSecret` to a random 32-byte hex string (`openssl rand -hex 32`)
4. Deploy:
   ```bash
   virtax-install up cluster.toml --dry-run
   virtax-install up cluster.toml
   ```

## 5. Run Live Verification

```bash
export VIRTAX_API=<PUBLIC_IP>
export VIRTAX_API_KEY=$(cat .virtax-state/api-key)

node dist/src/cli/index.js status
node dist/src/cli/index.js fork <machine-id> --count 3 --network <net-id>
node dist/src/cli/index.js hibernate-bench <machine-id>
```

On the worker host, scrape Prometheus metrics directly (guest microVMs are denied `/metrics` with HTTP 403):

```bash
curl -fsS http://169.254.169.254/metrics
```

## 6. Clean Up

Stop compute immediately when idle:

```bash
aws ec2 stop-instances --region "$AWS_REGION" --instance-ids "$INSTANCE_ID"
```

Terminate everything after recording your demo:

```bash
aws ec2 terminate-instances --region "$AWS_REGION" --instance-ids "$INSTANCE_ID"
aws ec2 wait instance-terminated --region "$AWS_REGION" --instance-ids "$INSTANCE_ID"
aws ec2 delete-security-group --region "$AWS_REGION" --group-id "$SG_ID"
aws ec2 delete-key-pair --region "$AWS_REGION" --key-name virtax-pulse-key
```
