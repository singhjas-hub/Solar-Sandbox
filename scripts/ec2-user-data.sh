#!/bin/bash
# Solar Sandbox on a single EC2 instance (Ubuntu 24.04).
# Paste this whole file into "Advanced details -> User data" when launching the instance.
# It installs Docker, downloads the app, creates secrets and starts all services.
# The first start takes about 5-10 minutes (building the images). Then open http://<public IP>.
#
# >>> Change the admin password on the next line before pasting <<<
ADMIN_PASSWORD="change-me-please"
REPO_URL="https://github.com/singhjas-hub/Solar-Sandbox.git"

set -euxo pipefail
exec > >(tee -a /var/log/solar-setup.log) 2>&1   # progress log: sudo tail -f /var/log/solar-setup.log

# 1. Docker (with the compose and buildx plugins)
curl -fsSL https://get.docker.com | sh
systemctl enable --now docker
usermod -aG docker ubuntu || true

# 2. a little swap, so building the images never runs out of memory
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
  echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 3. the app
APP=/opt/solar-sandbox
if [ ! -d "$APP/.git" ]; then git clone "$REPO_URL" "$APP"; fi
cd "$APP"

# 4. secrets: random values for everything except the admin password chosen above
if [ ! -f .env ]; then
  cat > .env <<EOF
ADMIN_USERNAME=admin
ADMIN_PASSWORD=${ADMIN_PASSWORD}
JWT_SECRET=$(openssl rand -hex 32)
INTERNAL_TOKEN=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 16)
AGENT_MODE=offline
EOF
  chmod 600 .env
fi

# 5. build and start everything (containers restart by themselves after a reboot)
docker compose -f docker-compose.yml -f docker-compose.cloud.yml up -d --build

# 6. a one-command updater: pull the latest code from GitHub and rebuild
cat > /usr/local/bin/solar-update <<'EOF'
#!/bin/bash
set -e
cd /opt/solar-sandbox
git pull --ff-only
docker compose -f docker-compose.yml -f docker-compose.cloud.yml up -d --build
docker compose ps
EOF
chmod +x /usr/local/bin/solar-update

echo "Solar Sandbox is up: http://$(curl -s https://checkip.amazonaws.com)"
