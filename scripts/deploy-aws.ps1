# Build every image, push it to Amazon ECR and deploy to the current kubectl cluster.
# Usage (PowerShell):  .\scripts\deploy-aws.ps1 -Region us-east-1 [-Tag v1]
param([string]$Region = "us-east-1", [string]$Tag = "latest")
$ErrorActionPreference = "Stop"
$Account = (aws sts get-caller-identity --query Account --output text)
$Registry = "$Account.dkr.ecr.$Region.amazonaws.com"
aws ecr get-login-password --region $Region | docker login --username AWS --password-stdin $Registry

$services = @{
  "gateway"    = @{ context = "."; file = "services/gateway/Dockerfile" }
  "simulation" = @{ context = "services/simulation"; file = "services/simulation/Dockerfile" }
  "scenarios"  = @{ context = "services/scenarios"; file = "services/scenarios/Dockerfile" }
  "stats"      = @{ context = "services/stats"; file = "services/stats/Dockerfile" }
  "realtime"   = @{ context = "services/realtime"; file = "services/realtime/Dockerfile" }
  "agent"      = @{ context = "services/agent"; file = "services/agent/Dockerfile" }
}
foreach ($name in $services.Keys) {
  $repo = "solar-sandbox-$name"
  aws ecr describe-repositories --repository-names $repo --region $Region 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { aws ecr create-repository --repository-name $repo --region $Region | Out-Null }
  $image = "$Registry/${repo}:$Tag"
  docker build -t $image -f $services[$name].file $services[$name].context
  docker push $image
}

New-Item -ItemType Directory -Force k8s/rendered | Out-Null
Get-ChildItem k8s/*.yaml | Where-Object { $_.Name -ne "eks-cluster.yaml" } | ForEach-Object {
  (Get-Content $_.FullName -Raw).Replace("IMAGE_REGISTRY", $Registry).Replace("IMAGE_TAG", $Tag) |
    Set-Content "k8s/rendered/$($_.Name)"
}
kubectl apply -f k8s/rendered/
kubectl -n solar-sandbox rollout restart deployment gateway simulation scenarios stats realtime agent
Write-Host "`nWaiting for the load balancer address (can take 2-3 minutes)..."
kubectl -n solar-sandbox get service gateway -w
