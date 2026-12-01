#!/usr/bin/env bash
# Provisions weColab on Google Cloud and deploys it to Cloud Run.
#   Cloud SQL for PostgreSQL 17  → all records (DATABASE_URL, stored in Secret Manager)
#   Cloud Storage bucket         → uploaded files and versions
#   Cloud Run                    → the app container (built from this directory by Cloud Build)
#
# Safe to re-run: existing resources are reused, and only the app is redeployed.
# This creates billable resources. Rough minimum cost: Cloud SQL db-f1-micro ≈ US$10/month, plus storage and usage.
#
# Usage:  PROJECT_ID=my-project REGION=asia-south1 ./scripts/gcp-deploy.sh
set -euo pipefail

PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"
REGION="${REGION:-asia-south1}"
SERVICE="${SERVICE:-wecolab}"
SQL_INSTANCE="${SQL_INSTANCE:-wecolab-db}"
SQL_TIER="${SQL_TIER:-db-f1-micro}"          # shared-core; use db-custom-1-3840 or larger for production
DB_NAME="${DB_NAME:-wecolab}"
DB_USER="${DB_USER:-wecolab}"
BUCKET="${BUCKET:-${PROJECT_ID}-wecolab-files}"
SA_NAME="${SA_NAME:-wecolab-run}"
SECRET="${SECRET:-wecolab-database-url}"

[[ -n "$PROJECT_ID" ]] || { echo "Set PROJECT_ID (or run: gcloud config set project <id>)"; exit 1; }
SA="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
CONN="${PROJECT_ID}:${REGION}:${SQL_INSTANCE}"
g() { gcloud --project "$PROJECT_ID" "$@"; }
step() { printf '\n==> %s\n' "$*"; }

step "Enabling APIs"
g services enable run.googleapis.com sqladmin.googleapis.com storage.googleapis.com \
  secretmanager.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com

step "Service account $SA"
g iam service-accounts describe "$SA" >/dev/null 2>&1 || \
  g iam service-accounts create "$SA_NAME" --display-name "weColab Cloud Run"
g projects add-iam-policy-binding "$PROJECT_ID" --member "serviceAccount:$SA" --role roles/cloudsql.client --condition=None >/dev/null

step "Cloud Storage bucket gs://$BUCKET"
g storage buckets describe "gs://$BUCKET" >/dev/null 2>&1 || \
  g storage buckets create "gs://$BUCKET" --location "$REGION" --uniform-bucket-level-access --public-access-prevention
g storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$SA" --role roles/storage.objectAdmin >/dev/null

step "Cloud SQL instance $SQL_INSTANCE (this can take ~10 minutes the first time)"
g sql instances describe "$SQL_INSTANCE" >/dev/null 2>&1 || \
  g sql instances create "$SQL_INSTANCE" --database-version POSTGRES_17 --edition ENTERPRISE --tier "$SQL_TIER" \
    --region "$REGION" --storage-auto-increase --backup-start-time 02:00 --enable-point-in-time-recovery
g sql databases describe "$DB_NAME" --instance "$SQL_INSTANCE" >/dev/null 2>&1 || \
  g sql databases create "$DB_NAME" --instance "$SQL_INSTANCE"

step "Database credentials in Secret Manager ($SECRET)"
if ! g secrets describe "$SECRET" >/dev/null 2>&1; then
  DB_PASS="$(openssl rand -hex 24)"
  if g sql users list --instance "$SQL_INSTANCE" --format 'value(name)' | grep -qx "$DB_USER"; then
    g sql users set-password "$DB_USER" --instance "$SQL_INSTANCE" --password "$DB_PASS"
  else
    g sql users create "$DB_USER" --instance "$SQL_INSTANCE" --password "$DB_PASS"
  fi
  printf 'postgresql://%s:%s@/%s?host=/cloudsql/%s' "$DB_USER" "$DB_PASS" "$DB_NAME" "$CONN" | \
    g secrets create "$SECRET" --replication-policy automatic --data-file -
  unset DB_PASS
fi
g secrets add-iam-policy-binding "$SECRET" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor >/dev/null

step "Building and deploying $SERVICE to Cloud Run"
# Cloud Run caps HTTP/1 request bodies at 32 MiB, so uploads are limited to 32 MB there.
g run deploy "$SERVICE" --source . --region "$REGION" \
  --service-account "$SA" \
  --add-cloudsql-instances "$CONN" \
  --set-secrets "DATABASE_URL=${SECRET}:latest" \
  --set-env-vars "WECOLAB_GCS_BUCKET=${BUCKET},WECOLAB_ALLOW_SIGNUP=false,WECOLAB_MAX_UPLOAD_MB=32" \
  --allow-unauthenticated --memory 512Mi --cpu 1 --min-instances 0 --max-instances 3 --concurrency 40

URL="$(g run services describe "$SERVICE" --region "$REGION" --format 'value(status.url)')"
printf '\nweColab is live at %s\nOpen it and create the first account — it becomes the administrator.\n' "$URL"
