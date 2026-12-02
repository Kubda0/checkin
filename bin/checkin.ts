#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CheckinStack } from '../lib/checkin-stack';

const app = new cdk.App();
new CheckinStack(app, 'CheckinStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? 'us-west-2',
  },
});
