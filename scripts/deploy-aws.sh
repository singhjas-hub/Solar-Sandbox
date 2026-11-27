#!/usr/bin/env bash
# Build every image, push it to Amazon ECR and deploy to the current kubectl cluster.
# Usage:  ./scripts/deploy-aws.sh [region] [tag]
set -euo pipefail
REGION=${1:-us-east-1}; TAG=${2:-latest}
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
REGISTRY="$ACCOUNT.dkr.ecr.$REGION.amazonaws.com"
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"

build() { # name context dockerfile
  local repo="solar-sandbox-$1"
  aws ecr describe-repositories --repository-names "$repo" --region "$REGION" >/dev/null 2>&1 ||
    aws ecr create-repository --repository-name "$repo" --region "$REGION" >/dev/null
  docker build -t "$REGISTRY/$repo:$TAG" -f "$3" "$2"
  docker push "$REGISTRY/$repo:$TAG"
}
build gateway . services/gateway/Dockerfile
for s in simulation scenarios stats realtime agent; do build "$s" "services/$s" "services/$s/Dockerfile"; done

mkdir -p k8s/rendered
for f in k8s/*.yaml; do
  [ "$(basename "$f")" = eks-cluster.yaml ] && continue
  sed -e "s|IMAGE_REGISTRY|$REGISTRY|g" -e "s|IMAGE_TAG|$TAG|g" "$f" > "k8s/rendered/$(basename "$f")"
done
kubectl apply -f k8s/rendered/
kubectl -n solar-sandbox rollout restart deployment gateway simulation scenarios stats realtime agent
echo "Waiting for the load balancer address (can take 2-3 minutes)..."
kubectl -n solar-sandbox get service gateway -w
