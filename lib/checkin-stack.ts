import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as amplify from 'aws-cdk-lib/aws-amplify';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as ses from 'aws-cdk-lib/aws-ses';

export class CheckinStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const domainName: string = this.node.tryGetContext('domainName');
    const hostedZoneName: string = this.node.tryGetContext('hostedZone');
    const fromAddress: string = this.node.tryGetContext('fromAddress');
    const createSesIdentity = String(this.node.tryGetContext('createSesIdentity')) !== 'false';
    const siteUrl = `https://${domainName}`;

    // ---- Email (SES) ----
    if (createSesIdentity) {
      const zone = route53.HostedZone.fromLookup(this, 'Zone', { domainName: hostedZoneName });
      new ses.EmailIdentity(this, 'DomainIdentity', {
        identity: ses.Identity.publicHostedZone(zone),
      });
    }

    // ---- Data ----
    const table = new dynamodb.Table(this, 'People', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // test app; change to RETAIN before real use
    });

    const commonEnv = {
      TABLE: table.tableName,
      FROM_ADDRESS: fromAddress,
      SITE_URL: siteUrl,
    };
    const code = lambda.Code.fromAsset(path.join(__dirname, '..', 'lambda'), {
      exclude: ['*.test.mjs'],
    });

    // ---- API ----
    const apiFn = new lambda.Function(this, 'ApiFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'api.handler',
      code,
      memorySize: 256,
      timeout: cdk.Duration.seconds(10),
      environment: commonEnv,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });
    table.grantReadWriteData(apiFn);
    apiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:CreateEmailIdentity'],
      resources: ['*'],
    }));

    const api = new apigwv2.HttpApi(this, 'Api', {
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [apigwv2.CorsHttpMethod.ANY],
        allowHeaders: ['content-type'],
      },
    });
    const stage = api.defaultStage!.node.defaultChild as apigwv2.CfnStage;
    stage.defaultRouteSettings = { throttlingBurstLimit: 20, throttlingRateLimit: 10 };

    const integ = new HttpLambdaIntegration('ApiInteg', apiFn);
    const routes: [string, apigwv2.HttpMethod][] = [
      ['/signup', apigwv2.HttpMethod.POST],
      ['/people', apigwv2.HttpMethod.GET],
      ['/u/{token}', apigwv2.HttpMethod.GET],
      ['/u/{token}', apigwv2.HttpMethod.PUT],
      ['/u/{token}', apigwv2.HttpMethod.DELETE],
      ['/u/{token}/times', apigwv2.HttpMethod.POST],
      ['/u/{token}/times/{tid}', apigwv2.HttpMethod.DELETE],
      ['/u/{token}/times/{tid}/check', apigwv2.HttpMethod.POST],
    ];
    for (const [p, m] of routes) {
      api.addRoutes({ path: p, methods: [m], integration: integ });
    }

    // ---- Worker: runs every minute, sends reminders and friend alerts ----
    const workerFn = new lambda.Function(this, 'WorkerFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'worker.handler',
      code,
      memorySize: 256,
      timeout: cdk.Duration.seconds(50),
      environment: commonEnv,
      logRetention: logs.RetentionDays.ONE_MONTH,
    });
    table.grantReadWriteData(workerFn);
    workerFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ses:SendEmail', 'ses:SendRawEmail'],
      resources: ['*'], // in the SES sandbox the recipient identities must be allowed too
    }));
    new events.Rule(this, 'EveryMinute', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(1)),
      targets: [new targets.LambdaFunction(workerFn)],
    });

    // ---- Website: Amplify Hosting, manual (zip) deploys ----
    const app = new amplify.CfnApp(this, 'Site', { name: 'checkin', platform: 'WEB' });
    const branch = new amplify.CfnBranch(this, 'Main', {
      appId: app.attrAppId,
      branchName: 'main',
      stage: 'PRODUCTION',
    });
    const domain = new amplify.CfnDomain(this, 'Domain', {
      appId: app.attrAppId,
      domainName,
      subDomainSettings: [{ prefix: '', branchName: branch.branchName }],
    });
    domain.addDependency(branch);

    new cdk.CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new cdk.CfnOutput(this, 'AmplifyAppId', { value: app.attrAppId });
    new cdk.CfnOutput(this, 'SiteUrl', { value: siteUrl });
  }
}
