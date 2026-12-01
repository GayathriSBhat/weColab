#!/usr/bin/env bash
# Deploys weColab using only Google Cloud "Always Free" resources, plus a free external Postgres (e.g. Neon).
#
#   Cloud Run      (request-based billing) : app        — free: 2M requests, 180k vCPU-s, 360k GiB-s / month
#   Cloud Storage  (us-central1/west1/east1): files      — free: 5 GB-months, 5k Class A, 50k Class B ops
#   Secret Manager                          : DB URL     — free: 6 active secret versions, 10k accesses
#   Cloud Build + Artifact Registry         : container  — free: 2,500 build-minutes, 0.5 GB images
#   Neon (or any Postgres)                  : records    — Neon Free: 1 GB storage, 100 CU-hours / month
#
# Cloud SQL has no free tier, so the database lives outside GCP. Create a free Neon project (https://neon.com),
# pick a US region, copy its connection string, and replace "sslmode=require" with "sslmode=verify-full".
#
# Usage (first run needs DATABASE_URL; later runs reuse the stored secret):
#   PROJECT_ID=my-project DATABASE_URL='postgresql://…?sslmode=verify-full' ./scripts/gcp-free-tier.sh
# Optional: BILLING_ACCOUNT=XXXXXX-XXXXXX-XXXXXX ALERT_BUDGET=1  → email alert if spend ever exceeds US$1/month.
#
# Free limits are per billing account and can change; usage beyond them is billed. The script keeps the
# deployment small (max 2 instances, scale to zero, 32 MB uploads) and prunes old container images.
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"
REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-wecolab}"
BUCKET="${BUCKET:-${PROJECT_ID}-wecolab-files}"
SA_NAME="${SA_NAME:-wecolab-run}"
SECRET="${SECRET:-wecolab-database-url}"

[[ -n "$PROJECT_ID" ]] || { echo "Set PROJECT_ID (or run: gcloud config set project <id>)"; exit 1; }
case "$REGION" in us-central1|us-west1|us-east1) ;; *)
  echo "REGION must be us-central1, us-west1 or us-east1 — Cloud Storage's free tier only applies there."; exit 1;;
esac
SA="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
g() { gcloud --project "$PROJECT_ID" "$@"; }
step() { printf '\n==> %s\n' "$*"; }

step "Enabling APIs"
g services enable run.googleapis.com storage.googleapis.com secretmanager.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com

step "Service account $SA"
g iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  g iam service-accounts create "$SA_NAME" --display-name "weColab Cloud Run"

step "Cloud Storage bucket gs://$BUCKET ($REGION, Standard class)"
if ! g storage buckets describe "gs://$BUCKET" >/dev/null 2>&1; then
  # Soft delete is disabled because soft-deleted bytes count toward the 5 GB free quota;
  # weColab has its own recycle bin for user deletions.
  g storage buckets create "gs://$BUCKET" --location "$REGION" --default-storage-class STANDARD \
    --uniform-bucket-level-access --public-access-prevention --soft-delete-duration 0
fi
g storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$SA" --role roles/storage.objectAdmin >/dev/null

step "Database URL in Secret Manager ($SECRET)"
if ! g secrets describe "$SECRET" >/dev/null 2>&1; then
  [[ -n "${DATABASE_URL:-}" ]] || { echo "First run: set DATABASE_URL to your Neon (or other Postgres) connection string."; exit 1; }
  printf '%s' "$DATABASE_URL" | g secrets create "$SECRET" --replication-policy automatic --data-file -
elif [[ -n "${DATABASE_URL:-}" ]]; then
  printf '%s' "$DATABASE_URL" | g secrets versions add "$SECRET" --data-file -
  # Keep only the newest version enabled so we stay within the 6 free active versions.
  for v in $(g secrets versions list "$SECRET" --filter 'state=ENABLED' --sort-by '~createTime' --format 'value(name)' | tail -n +2); do
    g secrets versions disable "$v" --secret "$SECRET" --quiet >/dev/null
  done
fi
g secrets add-iam-policy-binding "$SECRET" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor >/dev/null

step "Building and deploying $SERVICE to Cloud Run (request-based billing, scale to zero)"
g run deploy "$SERVICE" --source . --region "$REGION" \
  --service-account "$SA" \
  --set-secrets "DATABASE_URL=${SECRET}:latest" \
  --set-env-vars "WECOLAB_GCS_BUCKET=${BUCKET},WECOLAB_ALLOW_SIGNUP=false,WECOLAB_MAX_UPLOAD_MB=32" \
  --allow-unauthenticated --cpu-throttling --memory 512Mi --cpu 1 \
  --min-instances 0 --max-instances 2 --concurrency 40

step "Pruning old container images (stay under the 0.5 GB Artifact Registry free tier)"
POLICY="$(mktemp)"
cat > "$POLICY" <<'JSON'
[
  {"name": "keep-latest-2", "action": {"type": "Keep"}, "mostRecentVersions": {"keepCount": 2}},
  {"name": "delete-older", "action": {"type": "Delete"}, "condition": {"tagState": "any", "olderThan": "1d"}}
]
JSON
g artifacts repositories set-cleanup-policies cloud-run-source-deploy --location "$REGION" --policy "$POLICY" --no-dry-run >/dev/null \
  || echo "  (could not set the cleanup policy; delete old images manually if storage grows)"
rm -f "$POLICY"

if [[ -n "${BILLING_ACCOUNT:-}" ]]; then
  step "Budget alert at US\$${ALERT_BUDGET:-1}/month on billing account $BILLING_ACCOUNT"
  g services enable billingbudgets.googleapis.com
  gcloud billing budgets list --billing-account "$BILLING_ACCOUNT" --format 'value(displayName)' | grep -qx 'weColab free tier' || \
    gcloud billing budgets create --billing-account "$BILLING_ACCOUNT" --display-name 'weColab free tier' \
      --budget-amount "${ALERT_BUDGET:-1}USD" --threshold-rule percent=0.5 --threshold-rule percent=1.0 \
      --filter-projects "projects/$PROJECT_ID"
fi

URL="$(g run services describe "$SERVICE" --region "$REGION" --format 'value(status.url)')"
printf '\nweColab is live at %s\nOpen it and create the first account: it becomes the administrator.\n' "$URL"
printf 'The first request after idle time takes a few seconds (Cloud Run and Neon both scale to zero).\n'
