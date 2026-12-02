#!/usr/bin/env bash
# Deploys the backend with CDK, then pushes the web page to Amplify as a manual (zip) deployment.
set -euo pipefail
cd "$(dirname "$0")"
export AWS_REGION="${AWS_REGION:-us-west-2}"
export CDK_DEFAULT_REGION="$AWS_REGION"

if [[ "${1:-}" != "--web-only" ]]; then
  npx cdk deploy --require-approval never --outputs-file cdk-outputs.json
fi

API=$(node -p "require('./cdk-outputs.json').CheckinStack.ApiUrl")
APP=$(node -p "require('./cdk-outputs.json').CheckinStack.AmplifyAppId")
echo "window.CHECKIN_API = '${API}';" > web/config.js

rm -f site.zip
(cd web && zip -qr ../site.zip index.html config.js)

read -r JOB URL < <(aws amplify create-deployment --app-id "$APP" --branch-name main \
  --query '[jobId,zipUploadUrl]' --output text)
curl -sSf -X PUT -H 'Content-Type: application/zip' --upload-file site.zip "$URL" >/dev/null
aws amplify start-deployment --app-id "$APP" --branch-name main --job-id "$JOB" \
  --query 'jobSummary.status' --output text
echo "Site: $(node -p "require('./cdk-outputs.json').CheckinStack.SiteUrl")"
